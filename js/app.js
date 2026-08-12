/**
 * Wiring: connect, poll, recompute, render.
 *
 * One mutable `state` object holds everything derived from the network; every poll
 * refreshes it and calls render(). No partial DOM updates — the board is small enough
 * that a full re-render per poll is cheaper than tracking diffs.
 */

import {
  CONNECT_ATTEMPTS, CONNECT_RETRY_MS, LEAGUE_RECHECK_POLLS, PATHS, POLL_BACKOFF_MAX_MS,
  POLL_INTERVAL_MS, SPORT, STORAGE_KEYS,
} from './config.js';
import {
  getDraft, getDraftPicks, getLeague, getLeagueDrafts, getLeagueRosters, getLeagueUsers,
  getPlayers, getUser, clearEtags,
} from './sleeper.js';
import { computeDraftState, findMySlot, indexPicks } from './draftState.js';
import { buildMarket, demandAhead } from './market.js';
import { parseRankings } from './rankings.js';
import { computeNeeds, needScoreByPosition } from './roster.js';
import {
  depletedPositions, forceGoalkeeperPick, goalkeeperOptions, leagueClubs, recommend,
  unrankedFallback,
} from './recommend.js';
import * as ui from './ui.js';
import { startReplay, isReplayMode } from '../tools/replay.mjs';

const state = {
  connection: { leagueId: '', draftId: '', username: '', pollSeconds: POLL_INTERVAL_MS / 1000 },
  league: null,
  draft: null,
  picks: [],
  players: {},
  ranked: [],
  rankedByPlayerId: new Map(),
  userId: null,
  myRosterId: null,
  mySlot: null,
  teamNameByRosterId: new Map(),
  teamNameBySlot: new Map(),
  // playerId -> 'must' | 'star' | 'flag' | 'never'. One map rather than a set per mark,
  // so the four are mutually exclusive by construction.
  marks: new Map(),
  filters: { pos: 'ALL', query: '', hideDrafted: false, groupByRound: false },
  banners: [],
  lastSyncedAt: null,
  polling: false,
  pollTimer: null,
  backoffMs: 0,
  nextPollAt: null,
  lastPickCount: 0,
  pollsSinceLeagueCheck: 0,
};

/* ---------- persistence ---------- */

function loadStored() {
  try {
    const connection = JSON.parse(localStorage.getItem(STORAGE_KEYS.connection) || 'null');
    if (connection) Object.assign(state.connection, connection);
    const marks = JSON.parse(localStorage.getItem(STORAGE_KEYS.marks) || 'null');
    if (marks?.byPlayer) {
      state.marks = new Map(Object.entries(marks.byPlayer));
    } else if (marks) {
      // Migrate the v1 shape ({starred: [], flagged: []}) so existing marks survive.
      for (const playerId of marks.starred ?? []) state.marks.set(playerId, 'star');
      for (const playerId of marks.flagged ?? []) state.marks.set(playerId, 'flag');
    }
  } catch (error) {
    console.warn('ignoring unreadable localStorage', error);
  }
}

function saveConnection() {
  localStorage.setItem(STORAGE_KEYS.connection, JSON.stringify(state.connection));
}

function saveMarks() {
  localStorage.setItem(STORAGE_KEYS.marks, JSON.stringify({
    byPlayer: Object.fromEntries(state.marks),
  }));
}

/* ---------- static data ---------- */

async function loadStaticData() {
  let csvText;
  let mapJson;
  try {
    [csvText, mapJson] = await Promise.all([
      fetch(PATHS.rankingsCsv).then((r) => r.text()),
      fetch(PATHS.playerMap).then((r) => (r.ok ? r.json() : null)),
    ]);
  } catch (error) {
    throw new Error(
      location.protocol === 'file:'
        ? 'Opened as a file:// page, which blocks loading the rankings. Run `bash serve.sh` and open http://localhost:8000 instead.'
        : `Could not load ${PATHS.rankingsCsv} — is the server running from the project root?`,
    );
  }

  const ranked = parseRankings(csvText);
  state.players = await getPlayers(PATHS.playersSnapshot, SPORT);

  if (!mapJson) {
    addBanner('error', 'data/player-map.json is missing — run `node tools/buildPlayerMap.mjs`. Live picks cannot be matched to rankings.');
    state.ranked = ranked.map((p) => ({ ...p, playerId: null }));
    return;
  }

  // Join the CSV pool onto Sleeper identity. Sleeper's team and position win: they
  // reflect transfers the rankings predate, and they're what the draft enforces.
  const byRank = mapJson.byRank ?? {};
  state.ranked = ranked.map((player) => {
    const entry = byRank[player.rank];
    return {
      ...player,
      playerId: entry?.playerId ?? null,
      name: entry?.sleeperName || player.name,
      team: entry?.team || player.team,
      pos: entry?.pos || player.pos,
    };
  });

  state.rankedByPlayerId = new Map(
    state.ranked.filter((p) => p.playerId).map((p) => [p.playerId, p]),
  );

  const unmapped = state.ranked.filter((p) => !p.playerId);
  if (unmapped.length) {
    addBanner('warn', `${unmapped.length} ranked players have no Sleeper id — they will never show as drafted. Re-run tools/buildPlayerMap.mjs.`);
  }
}

/* ---------- connect ---------- */

/**
 * Connect, retrying transient failures rather than surfacing the first one.
 *
 * Only network-layer failures are retried — a 404 on the league id will fail the same
 * way four times, so it's reported immediately.
 */
async function connectWithRetry() {
  for (let attempt = 1; attempt <= CONNECT_ATTEMPTS; attempt += 1) {
    try {
      await connect();
      return;
    } catch (error) {
      const retryable = error.message.startsWith('Could not reach Sleeper');
      if (!retryable || attempt === CONNECT_ATTEMPTS) throw error;

      ui.renderSync({
        status: 'idle',
        text: `connect failed, retrying (${attempt}/${CONNECT_ATTEMPTS - 1})…`,
      });
      await new Promise((resolve) => { setTimeout(resolve, CONNECT_RETRY_MS * attempt); });
    }
  }
}

/**
 * Throw away everything derived from the network and resolve it again.
 *
 * Use after a league reset, a re-draft, or any time the board looks out of step: it
 * re-reads the league (including which draft is current), the rosters, my roster_id and
 * draft slot, and drops every cached ETag. Marks and connection settings survive.
 */
async function fullRefresh(reason) {
  stopPolling();
  clearEtags();

  state.draft = null;
  state.picks = [];
  state.myRosterId = null;
  state.mySlot = null;
  state.teamNameByRosterId = new Map();
  state.teamNameBySlot = new Map();
  state.lastSyncedAt = null;

  ui.renderSync({ status: 'idle', text: 'refreshing…' });
  try {
    await connectWithRetry();
    // Added after connecting, not before: connect() clears banners, so a reason set
    // up front would be wiped by the very refresh it triggered.
    if (reason) addBanner('info', reason);
  } catch (error) {
    reportConnectFailure(error);
  }
}

async function connect() {
  clearBanners();
  const { leagueId, username } = state.connection;

  ui.renderSync({ status: 'idle', text: 'connecting…' });

  state.league = await getLeague(leagueId);
  ui.renderLeagueName(`${state.league.name} · ${state.league.sport}`);

  if (state.league.sport !== SPORT) {
    addBanner('warn', `League sport is "${state.league.sport}", expected "${SPORT}". Player data may not match.`);
  }

  // The league's own draft_id is authoritative. Resetting a league creates a *new*
  // draft, so a stored id silently goes stale and the app would poll a draft nobody is
  // using — which looks exactly like polling being broken.
  const leagueDraftId = state.league.draft_id
    ?? (await getLeagueDrafts(leagueId))[0]?.draft_id
    ?? '';

  if (!leagueDraftId && !state.connection.draftId) {
    throw new Error('No draft found for this league');
  }
  if (leagueDraftId && state.connection.draftId && leagueDraftId !== state.connection.draftId) {
    addBanner('info', `This league now points at a different draft (${leagueDraftId}) — switched to it. The old one was ${state.connection.draftId}.`);
    state.connection.draftId = leagueDraftId;
  } else if (!state.connection.draftId) {
    state.connection.draftId = leagueDraftId;
  }

  const [draft, users, rosters, user] = await Promise.all([
    getDraft(state.connection.draftId),
    getLeagueUsers(leagueId),
    getLeagueRosters(leagueId),
    getUser(username),
  ]);

  state.draft = draft;
  state.userId = user?.user_id ?? null;
  if (!state.userId) addBanner('warn', `Username "${username}" not found — roster and need tracking are off.`);

  const displayNameByUserId = new Map(
    users.map((u) => [u.user_id, u.metadata?.team_name || u.display_name || u.user_id]),
  );

  state.teamNameByRosterId = new Map();
  for (const roster of rosters) {
    const name = roster.owner_id ? displayNameByUserId.get(roster.owner_id) : null;
    state.teamNameByRosterId.set(roster.roster_id, name ?? `Team ${roster.roster_id} (empty)`);
    if (state.userId && roster.owner_id === state.userId) state.myRosterId = roster.roster_id;
  }

  if (state.userId && state.myRosterId == null) {
    addBanner('warn', 'You do not own a roster in this league — need tracking is off.');
  }

  refreshSlotMapping();
  saveConnection();
  fillConnectionForm();
  startPolling();
}

/** Keep the form showing what's actually in use — the draft id can change under us. */
function fillConnectionForm() {
  document.getElementById('leagueId').value = state.connection.leagueId;
  document.getElementById('draftId').value = state.connection.draftId;
  document.getElementById('username').value = state.connection.username;
  document.getElementById('pollSeconds').value = state.connection.pollSeconds;
}

/**
 * Draft order can arrive after connect, so this is re-run on every poll rather than
 * cached — pre-draft `draft_order` is null and `slot_to_roster_id` is a placeholder.
 */
function refreshSlotMapping() {
  state.mySlot = findMySlot(state.draft, state.userId, state.myRosterId);

  state.teamNameBySlot = new Map();
  const slotToRoster = state.draft?.slot_to_roster_id ?? {};
  if (state.draft?.draft_order) {
    for (const [slot, rosterId] of Object.entries(slotToRoster)) {
      state.teamNameBySlot.set(Number(slot), state.teamNameByRosterId.get(Number(rosterId)) ?? `slot ${slot}`);
    }
  }
}

/* ---------- polling ---------- */

function startPolling() {
  stopPolling();
  state.polling = true;
  state.backoffMs = 0;
  poll();
}

function stopPolling() {
  state.polling = false;
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

async function poll() {
  if (!state.polling) return;

  try {
    // Draft status can change under us (pre_draft -> drafting): re-read it so the
    // draft order and slot mapping appear as soon as they exist.
    if (!state.draft || state.draft.status !== 'complete') {
      state.draft = await getDraft(state.connection.draftId);
      refreshSlotMapping();
    }

    // Re-read the league occasionally so a reset is noticed without being told. It
    // creates a new draft, and nothing else in the poll loop would ever see that.
    state.pollsSinceLeagueCheck = (state.pollsSinceLeagueCheck ?? 0) + 1;
    if (state.pollsSinceLeagueCheck >= LEAGUE_RECHECK_POLLS) {
      state.pollsSinceLeagueCheck = 0;
      const league = await getLeague(state.connection.leagueId);
      if (league.draft_id && league.draft_id !== state.connection.draftId) {
        state.league = league;
        await fullRefresh('The league switched to a new draft — resynced automatically.');
        return;
      }
      state.league = league;
    }

    const { picks, notModified } = await getDraftPicks(state.connection.draftId);
    if (picks) state.picks = picks;

    // Picks going backwards means the draft was reset under us; the roster and slot
    // mapping we cached are no longer trustworthy.
    if (picks && picks.length < state.lastPickCount) {
      state.lastPickCount = 0;
      await fullRefresh('Pick count dropped — the draft was reset, so everything was resynced.');
      return;
    }
    state.lastPickCount = picks?.length ?? state.lastPickCount;

    state.lastSyncedAt = Date.now();
    state.backoffMs = 0;
    // Nothing changed since the last poll — skip the re-render, keep the clock ticking.
    if (!notModified) render();

    if (state.draft.status === 'complete') {
      stopPolling();
      ui.renderSync({ status: 'idle', text: 'draft complete — polling stopped' });
      return;
    }
  } catch (error) {
    // Back off, but keep the loop alive and say so — a silently dead poller during a
    // draft is worse than a noisy one.
    state.backoffMs = Math.min(
      state.backoffMs ? state.backoffMs * 2 : state.connection.pollSeconds * 1000,
      POLL_BACKOFF_MAX_MS,
    );
    ui.renderSync({ status: 'error', text: `${error.message} — retrying in ${Math.round(state.backoffMs / 1000)}s` });
  }

  const delay = state.backoffMs || state.connection.pollSeconds * 1000;
  state.nextPollAt = Date.now() + delay;
  state.pollTimer = setTimeout(poll, delay);
}

/** Ticks the "next poll in Xs" text without re-rendering the board. */
function tickSyncLabel() {
  if (!state.polling || state.backoffMs) return;
  if (!state.lastSyncedAt) return;

  const ago = Math.round((Date.now() - state.lastSyncedAt) / 1000);
  const next = state.nextPollAt ? Math.max(0, Math.ceil((state.nextPollAt - Date.now()) / 1000)) : 0;
  ui.renderSync({ status: 'live', text: `synced ${ago}s ago · next in ${next}s` });
}

/* ---------- render ---------- */

function render() {
  const draftState = computeDraftState({
    draft: state.draft,
    picks: state.picks,
    mySlot: state.mySlot,
  });

  const { draftedPlayerIds, byRosterId, unresolved } = indexPicks({
    picks: state.picks,
    playersById: state.players,
    rankedByPlayerId: state.rankedByPlayerId,
  });

  const pickByPlayerId = new Map();
  const allPicks = [];
  for (const [rosterId, entries] of byRosterId) {
    for (const entry of entries) {
      const withTeam = { ...entry, teamName: state.teamNameByRosterId.get(rosterId) };
      pickByPlayerId.set(entry.playerId, withTeam);
      allPicks.push(withTeam);
    }
  }
  allPicks.sort((a, b) => a.pickNo - b.pickNo);

  const myRoster = (byRosterId.get(state.myRosterId) ?? []).map((p) => ({
    name: p.name,
    position: p.position,
    playerId: p.playerId,
  }));

  const picksRemaining = state.mySlot
    ? draftState.myUpcomingPicks.length
    : Math.max(0, (state.draft?.settings?.rounds ?? 0) - myRoster.length);

  const needs = computeNeeds({
    roster: myRoster,
    rosterPositions: state.league?.roster_positions ?? [],
    picksRemaining,
  });
  const needScores = needScoreByPosition(needs.needs);

  const available = state.ranked.filter((p) => p.playerId && !draftedPlayerIds.has(p.playerId));
  const clubs = leagueClubs(state.ranked, allPicks);

  const market = buildMarket({
    draftState,
    picks: allPicks,
    byRosterId,
    draft: state.draft,
    rosterPositions: state.league?.roster_positions ?? [],
  });

  const result = recommend({
    available,
    needScores,
    picksUntilMyTurn: draftState.picksUntilMyTurn,
    marks: state.marks,
    market,
    teams: draftState.teams,
    currentRound: draftState.currentRound,
    unknownReason: draftState.mySlot == null
      ? 'draft order not published'
      : 'no picks left — your roster is full',
  });

  const goalkeepers = goalkeeperOptions({ playersById: state.players, draftedPlayerIds, clubs });
  if (needs.goalkeeperForced) forceGoalkeeperPick(result, goalkeepers, state.marks);

  // GK is always depleted (never ranked at all), so exclude it here — it has its own
  // dedicated panel rather than being mixed into the board.
  const depleted = depletedPositions(available, needScores).filter((pos) => pos !== 'GK');
  const unranked = depleted.length
    ? unrankedFallback({
      playersById: state.players,
      draftedPlayerIds,
      rankedPlayerIds: new Set(state.rankedByPlayerId.keys()),
      positions: depleted,
      clubs,
    })
    : [];

  ui.renderClock(draftState, state.teamNameBySlot);
  ui.renderRecommendations(result, { picksUntilMyTurn: draftState.picksUntilMyTurn });
  ui.renderBoard({
    players: state.ranked,
    draftedPlayerIds,
    pickByPlayerId,
    marks: state.marks,
    filters: state.filters,
    teams: draftState.teams,
    myRosterId: state.myRosterId,
    unranked,
  });
  ui.renderMarket(market, demandAhead(market), { teamsAhead: market.upcoming.length });
  ui.renderRoster(needs, { rosterLoaded: state.myRosterId != null });
  ui.renderGoalkeepers(goalkeepers, {
    needed: !needs.goalkeeperFilled,
    deferred: needs.gkDeferred,
    forced: needs.goalkeeperForced,
  });
  ui.renderPickLog(allPicks, {
    myRosterId: state.myRosterId,
    teamNameByRosterId: state.teamNameByRosterId,
  });

  updateStatusBanners(draftState, unresolved);
}

function updateStatusBanners(draftState, unresolved) {
  const persistent = state.banners.filter((b) => b.sticky);
  const banners = [...persistent];

  if (draftState.status === 'pre_draft') {
    banners.push({
      kind: 'info',
      text: state.mySlot == null
        ? 'Draft has not started and the draft order is not published yet — survival risk and picks-until-my-turn stay unavailable until it is.'
        : 'Draft has not started yet.',
    });
  }
  if (draftState.isComplete) {
    banners.push({ kind: 'info', text: 'Draft complete.' });
  }
  if (unresolved.length) {
    // Spec 5.3: never drop a pick silently — an unmatched pick means a drafted player
    // still shows as available.
    banners.push({
      kind: 'error',
      text: `${unresolved.length} pick(s) could not be matched to a player: ${unresolved.map((p) => p.player_id).join(', ')}. They are drafted but may still show as available.`,
    });
  }

  ui.renderBanners(banners);
}

function addBanner(kind, text) {
  state.banners.push({ kind, text, sticky: true });
  ui.renderBanners(state.banners);
}

/**
 * Report a connect failure that survived its retries, and offer a one-click retry —
 * mid-draft nobody wants to hunt through Settings to press Connect again.
 */
function reportConnectFailure(error) {
  ui.renderSync({ status: 'error', text: 'not connected' });
  addBanner('error', `Connect failed after ${CONNECT_ATTEMPTS} attempts: ${error.message}`);
  ui.showRetryButton(async () => {
    try {
      await connectWithRetry();
    } catch (retryError) {
      reportConnectFailure(retryError);
    }
  });
  document.getElementById('settings').classList.add('open');
}

function clearBanners() {
  state.banners = [];
  ui.renderBanners([]);
}

/* ---------- events ---------- */

function bindEvents() {
  document.getElementById('settingsToggle').addEventListener('click', () => {
    document.getElementById('settings').classList.toggle('open');
  });

  document.getElementById('connectForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    state.connection = {
      leagueId: String(form.get('leagueId')).trim(),
      draftId: String(form.get('draftId')).trim(),
      username: String(form.get('username')).trim(),
      pollSeconds: Math.max(2, Number(form.get('pollSeconds')) || 6),
    };
    document.getElementById('settings').classList.remove('open');
    try {
      await connectWithRetry();
    } catch (error) {
      reportConnectFailure(error);
    }
  });

  document.getElementById('refreshBtn').addEventListener('click', () => {
    if (!state.connection.leagueId) return;
    fullRefresh();
  });

  document.getElementById('disconnectBtn').addEventListener('click', () => {
    stopPolling();
    ui.renderSync({ status: 'idle', text: 'polling stopped' });
  });

  // Chrome throttles timers in hidden tabs — a backgrounded draft tab polls roughly
  // once a minute instead of every 6s, so the board can be badly stale on return.
  // Measured: an empty setTimeout chain runs at ~895ms/tick while hidden.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !state.polling) return;
    if (state.pollTimer) clearTimeout(state.pollTimer);
    ui.renderSync({ status: 'idle', text: 'tab refocused — resyncing…' });
    poll();
  });

  document.getElementById('search').addEventListener('input', (event) => {
    state.filters.query = event.target.value;
    render();
  });

  document.getElementById('posFilters').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-pos]');
    if (!button) return;
    state.filters.pos = button.dataset.pos;
    for (const b of event.currentTarget.querySelectorAll('button')) {
      b.classList.toggle('active', b === button);
    }
    render();
  });

  document.getElementById('hideDrafted').addEventListener('change', (event) => {
    state.filters.hideDrafted = event.target.checked;
    render();
  });

  document.getElementById('groupByRound').addEventListener('change', (event) => {
    state.filters.groupByRound = event.target.checked;
    render();
  });

  // The four marks are one scale, so setting any of them replaces whatever was there;
  // clicking the active one clears it.
  document.getElementById('board').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-mark]');
    if (!button) return;
    const { mark, playerId } = button.dataset;

    if (state.marks.get(playerId) === mark) state.marks.delete(playerId);
    else state.marks.set(playerId, mark);

    saveMarks();
    render();
  });
}

/* ---------- boot ---------- */

async function main() {
  loadStored();
  bindEvents();

  try {
    await loadStaticData();
  } catch (error) {
    // Without rankings there is no board at all, so fail loudly rather than leaving a
    // blank page that looks like a connection problem.
    ui.renderSync({ status: 'error', text: 'could not load rankings' });
    addBanner('error', error.message);
    document.getElementById('settings').classList.add('open');
    return;
  }

  // local-config.json is git-ignored; it only prefills the form so the IDs aren't
  // committed to a repo whose context files are public.
  if (!state.connection.leagueId) {
    try {
      const response = await fetch(PATHS.localConfig);
      if (response.ok) Object.assign(state.connection, await response.json());
    } catch {
      // No local config — the form stays empty and waits for input.
    }
  }

  fillConnectionForm();

  render();
  setInterval(tickSyncLabel, 1000);

  if (isReplayMode()) {
    startReplay(state, render, ui);
    return;
  }

  if (state.connection.leagueId && state.connection.username) {
    try {
      await connectWithRetry();
    } catch (error) {
      reportConnectFailure(error);
    }
  } else {
    ui.renderSync({ status: 'idle', text: 'not connected' });
    document.getElementById('settings').classList.add('open');
  }
}

main();
