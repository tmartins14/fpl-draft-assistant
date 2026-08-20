/**
 * Wiring: connect, poll, recompute, render.
 *
 * One mutable `state` object holds everything derived from the network; every poll
 * refreshes it and calls render(). No partial DOM updates — the board is small enough
 * that a full re-render per poll is cheaper than tracking diffs.
 */

import {
  CONNECT_ATTEMPTS, CONNECT_RETRY_MS, HIGH_DISAGREEMENT_PERCENTILE, LEAGUE_RECHECK_POLLS, PATHS,
  POLL_BACKOFF_MAX_MS, POLL_INTERVAL_MS, SPORT, STORAGE_KEYS,
} from './config.js';
import {
  getDraft, getDraftPicks, getLeague, getLeagueDrafts, getLeagueRosters, getLeagueUsers,
  getPlayers, getUser, clearEtags,
} from './sleeper.js';
import { computeDraftState, findMySlot, indexPicks } from './draftState.js';
import { buildMarket, demandAhead } from './market.js';
import { parseRankings } from './rankings.js';
import { computeNeeds, needScoreByPosition } from './roster.js';
import { analyzeDraft } from './analysis.js';
import {
  depletedPositions, forceGoalkeeperPick, goalkeeperOptions, leagueClubs, recommend,
  unrankedFallback,
} from './recommend.js';
import {
  articlesById, highDisagreementThreshold, joinTargetsToPlayerIds, playerIdByCanonicalName,
  sortedArticles,
} from './articles.js';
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
  filters: {
    pos: 'ALL', query: '', hideDrafted: false, groupByRound: false,
    // Neutral article-layer filters — combine by AND with everything above and with each
    // other. Persisted separately (STORAGE_KEYS.articleFilters) since pos/query/hideDrafted
    // have never been persisted.
    article: { mentioned: false, staleRisk: false, conflicts: false, highDisagreement: false },
  },
  banners: [],
  lastSyncedAt: null,
  view: 'board',
  // Article layer, all optional — stay at these empty defaults whenever data/targets.json is
  // absent or fails to load, which is every downstream consumer's no-op case.
  targets: null,
  articleDataByPlayerId: new Map(),
  articlesById: new Map(),
  playerIdByCanonicalName: new Map(),
  highDisagreementThreshold: null,
  expandedPlayerIds: new Set(),
  // Hand-written post-draft recap prose (content/draft-analysis.json). Optional, same
  // degrade-gracefully rule as targets.json — its absence just means blank blurbs.
  analysisContent: null,
  // rosterId -> expanded on the Draft Grades page. Click a team card to see its full
  // draft order; purely a UI toggle, not persisted.
  expandedAnalysisTeams: new Set(),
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
    const articleFilters = JSON.parse(localStorage.getItem(STORAGE_KEYS.articleFilters) || 'null');
    if (articleFilters) Object.assign(state.filters.article, articleFilters);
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

function saveArticleFilters() {
  localStorage.setItem(STORAGE_KEYS.articleFilters, JSON.stringify(state.filters.article));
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
    await loadArticleData(null);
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
      // Dual-eligible players (Sleeper's fantasy_positions, e.g. Szoboszlai is D/M) —
      // `pos` above stays the single value the CSV/tier pipeline is built around.
      positions: entry?.positions?.length ? entry.positions : [entry?.pos || player.pos],
    };
  });

  state.rankedByPlayerId = new Map(
    state.ranked.filter((p) => p.playerId).map((p) => [p.playerId, p]),
  );

  const unmapped = state.ranked.filter((p) => !p.playerId);
  if (unmapped.length) {
    addBanner('warn', `${unmapped.length} ranked players have no Sleeper id — they will never show as drafted. Re-run tools/buildPlayerMap.mjs.`);
  }

  await loadArticleData(mapJson);
  await loadAnalysisContent();
}

/**
 * Hand-written post-draft recap prose. Entirely optional and never throws — same
 * degrade-gracefully rule as the article layer: absence just means the analysis page
 * shows numbers with no blurb underneath, not a broken page.
 */
async function loadAnalysisContent() {
  try {
    // no-store: this file gets hand-edited and re-served without a version-busting
    // filename (see README's "Draft grades"), so a normal cached fetch can silently
    // show stale prose after a rewrite until the user does a hard refresh.
    const response = await fetch(PATHS.draftAnalysis, { cache: 'no-store' });
    if (response.ok) state.analysisContent = await response.json();
  } catch {
    // Absent or unreadable — the analysis page falls back to numbers-only.
  }
}

/**
 * Neutral article layer (build_targets.py's output). Entirely optional: its absence or any
 * failure loading it must never affect the board, so this never throws and never banners —
 * just a console note, same as a plain missing-file degrade.
 */
async function loadArticleData(mapJson) {
  let targets = null;
  try {
    const response = await fetch(PATHS.targets);
    if (response.ok) targets = await response.json();
  } catch {
    // Absent or unreadable — fall through with targets = null.
  }

  if (!targets || !mapJson) {
    console.info('data/targets.json not found — article layer disabled.');
    return;
  }

  state.targets = targets;
  const { byPlayerId, unresolved } = joinTargetsToPlayerIds(targets, mapJson);
  state.articleDataByPlayerId = byPlayerId;
  state.articlesById = articlesById(targets);
  state.playerIdByCanonicalName = playerIdByCanonicalName(byPlayerId);
  state.highDisagreementThreshold = highDisagreementThreshold(byPlayerId, HIGH_DISAGREEMENT_PERCENTILE);

  if (unresolved.length) {
    console.warn(`${unresolved.length} article-mentioned player(s) did not match a Sleeper id: ${unresolved.join(', ')}`);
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

/**
 * Clear marks and drop the connection entirely — for switching to a new draft, not for
 * resyncing an existing one (that's Refresh, which deliberately keeps marks and settings).
 *
 * "Drafted" status is never stored locally — it's derived fresh from Sleeper's picks on every
 * poll — so there is no local copy of it to reset while staying connected; it would just
 * reappear on the next sync. Disconnecting is what actually makes the board show nobody as
 * drafted. The draft id is dropped too (not the league id or username), since it's the one
 * connection field that's per-draft rather than per-league: a fresh Connect re-derives
 * whatever draft the league currently points at instead of reloading the old one.
 */
function resetAll() {
  stopPolling();
  clearEtags();

  state.marks = new Map();
  saveMarks();

  state.draft = null;
  state.picks = [];
  state.userId = null;
  state.myRosterId = null;
  state.mySlot = null;
  state.teamNameByRosterId = new Map();
  state.teamNameBySlot = new Map();
  state.lastSyncedAt = null;
  state.lastPickCount = 0;
  state.pollsSinceLeagueCheck = 0;
  state.expandedPlayerIds = new Set();

  state.connection.draftId = '';
  saveConnection();
  fillConnectionForm();

  clearBanners();
  ui.renderSync({ status: 'idle', text: 'not connected' });
  render();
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

  // Grades only mean something once every pick has happened — the recap is keyed off
  // the draft's own status, not the roster/board machinery below.
  const analysisData = draftState.isComplete && byRosterId.size
    ? (() => {
      const { teams, draftSteal, draftReach } = analyzeDraft({
        byRosterId,
        rosterPositions: state.league?.roster_positions ?? [],
      });
      const blurbByRosterId = new Map(
        Object.entries(state.analysisContent?.teams ?? {}).map(([id, t]) => [Number(id), t.blurb]),
      );
      return {
        complete: true,
        teams,
        draftSteal,
        draftReach,
        teamNameByRosterId: state.teamNameByRosterId,
        leagueSummary: state.analysisContent?.leagueSummary ?? '',
        blurbByRosterId,
        expandedTeamIds: state.expandedAnalysisTeams,
      };
    })()
    : { complete: false };

  const myRoster = (byRosterId.get(state.myRosterId) ?? []).map((p) => ({
    name: p.name,
    position: p.position,
    positions: p.positions,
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
    articleDataByPlayerId: state.articleDataByPlayerId,
    articlesById: state.articlesById,
    highDisagreementThreshold: state.highDisagreementThreshold,
    expandedPlayerIds: state.expandedPlayerIds,
  });
  ui.renderArticlesPage(sortedArticles(state.targets));
  ui.renderAnalysisPage(analysisData);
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

/** Jumps from an Articles-page chip to the player's board row, opening its mention detail. */
function jumpToPlayer(canonicalName) {
  const playerId = state.playerIdByCanonicalName.get(canonicalName);
  if (!playerId) return;

  // Query is set to the board's own spelling of the name (not necessarily the CSV canonical
  // name — they disagree on accents for ~1 in 6 players) so the existing search filter finds
  // it. This overwrites whatever the user was searching, which is the point of "jump".
  const boardName = state.rankedByPlayerId.get(playerId)?.name ?? canonicalName;
  state.filters.pos = 'ALL';
  state.filters.query = boardName;
  document.getElementById('search').value = boardName;
  for (const b of document.querySelectorAll('#posFilters button')) {
    b.classList.toggle('active', b.dataset.pos === 'ALL');
  }
  state.expandedPlayerIds.add(playerId);

  state.view = 'board';
  ui.setView('board');
  render();
  requestAnimationFrame(() => ui.flashRow(playerId));
}

/** Jumps from a row-detail mention to its Articles-page card. */
function jumpToArticle(articleId) {
  state.view = 'articles';
  ui.setView('articles');
  requestAnimationFrame(() => ui.flashArticleCard(articleId));
}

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

  document.getElementById('resetBtn').addEventListener('click', () => {
    const ok = window.confirm(
      'Reset all marks and disconnect? Your star/flag/must/never marks will be cleared and this cannot be undone.',
    );
    if (ok) resetAll();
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
    const markButton = event.target.closest('button[data-mark]');
    if (markButton) {
      const { mark, playerId } = markButton.dataset;
      if (state.marks.get(playerId) === mark) state.marks.delete(playerId);
      else state.marks.set(playerId, mark);
      saveMarks();
      render();
      return;
    }

    // 📄 badge: expand/collapse this row's article mentions. Purely a UI toggle, not persisted.
    const mentionToggle = event.target.closest('button[data-mention-toggle]');
    if (mentionToggle) {
      const playerId = mentionToggle.dataset.mentionToggle;
      if (state.expandedPlayerIds.has(playerId)) state.expandedPlayerIds.delete(playerId);
      else state.expandedPlayerIds.add(playerId);
      render();
      return;
    }

    // A mention's article title, inside the expanded detail — jump to that Articles card.
    const articleJump = event.target.closest('button[data-article-jump]');
    if (articleJump) jumpToArticle(articleJump.dataset.articleJump);
  });

  document.getElementById('pageNav').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-view]');
    if (!button) return;
    state.view = button.dataset.view;
    ui.setView(state.view);
  });

  // Sync button state from whatever loadStored() read out of localStorage.
  for (const button of document.querySelectorAll('#articleFilters button[data-artfilter]')) {
    button.classList.toggle('active', !!state.filters.article[button.dataset.artfilter]);
  }
  document.getElementById('articleFilters').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-artfilter]');
    if (!button) return;
    const key = button.dataset.artfilter;
    state.filters.article[key] = !state.filters.article[key];
    button.classList.toggle('active', state.filters.article[key]);
    saveArticleFilters();
    render();
  });

  document.getElementById('articleCards').addEventListener('click', (event) => {
    const chip = event.target.closest('button[data-player-jump]');
    if (chip) jumpToPlayer(chip.dataset.playerJump);
  });

  // Click a Draft Grades team card to expand/collapse its full draft order.
  document.getElementById('analysisCards').addEventListener('click', (event) => {
    const card = event.target.closest('.analysis-card');
    if (!card) return;
    const rosterId = Number(card.dataset.teamId);
    if (state.expandedAnalysisTeams.has(rosterId)) state.expandedAnalysisTeams.delete(rosterId);
    else state.expandedAnalysisTeams.add(rosterId);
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
