/**
 * Recommendation engine v2 — opportunity cost, not rank order.
 *
 * Still a heuristic, and still bound by the rule that every number must be explainable
 * out loud while the clock runs. What changed is the question it answers.
 *
 * v1 asked "who is best, adjusted for need?" — which inside this ranking set is close to
 * useless, because tiers 5 and 7 hold 58 of the 150 players and each spans about four
 * rounds. Consensus rank is flat across them, so ordering by it is nearly arbitrary
 * exactly where most picks happen.
 *
 * v2 asks the question a drafter actually faces: **how much better is this player than
 * whoever I could still get at this position next time round?** That difference — the
 * drop-off — is what makes taking a forward now over a better-ranked midfielder correct
 * when the forwards are about to disappear. Inside a flat tier every player has near
 * identical value, so drop-off and need decide, which is precisely "choose within a tier
 * based on who else is drafting".
 *
 * @typedef {Object} Candidate
 * @property {Object} player      Ranked CSV player, joined to Sleeper identity.
 * @property {number} value       Final score; the shortlist sort key.
 * @property {number} baseValue   Consensus value alone, 0..1.
 * @property {number} dropOff     baseValue minus the expected best still there next pick.
 * @property {number} survival    Probability they last until my next pick, 0..1.
 * @property {'high'|'medium'|'low'} risk
 * @property {string} riskLabel
 * @property {string} mark        must | star | flag | never | ''
 * @property {string[]} reasons   Why this player is where they are.
 * @property {{level: string, label: string}} variance
 */

import {
  DROPOFF_WEIGHT,
  ENDGAME_POSITION_THRESHOLD,
  FLAG_PENALTY,
  HIGH_VARIANCE_SPREAD,
  MUST_EARLY_ROUNDS,
  NEED_WEIGHT,
  NEVER_LATE_ROUNDS,
  NEVER_TIER_GAP,
  RISK_MEDIUM_FACTOR,
  STAR_BOOST,
  VALUE_DECAY,
} from './config.js';
import { survivalProbability } from './market.js';
import { varianceOf } from './rankings.js';

/**
 * Survival risk for a player sitting at `index` among available players, when `N`
 * picks happen before my next turn.
 *
 * The logic is just counting: if fewer than N undrafted players are ranked ahead of
 * someone, the picks between now and my turn can plausibly reach them.
 *
 * @param {number} index 0-based position in the available list
 * @param {number|null} picksUntilMyTurn
 * @returns {{risk: 'high'|'medium'|'low', label: string}}
 */
export function survivalRisk(index, picksUntilMyTurn, unknownReason = 'draft order not set') {
  if (picksUntilMyTurn == null) {
    // Two different causes, and conflating them reads as a bug during a draft: either
    // the order isn't published yet, or I simply have no picks left.
    return { risk: 'low', label: unknownReason };
  }
  if (picksUntilMyTurn === 0) {
    return { risk: 'low', label: 'on the clock now' };
  }
  if (index < picksUntilMyTurn) {
    return { risk: 'high', label: `only ${index} ranked ahead, ${picksUntilMyTurn} picks to go` };
  }
  if (index < picksUntilMyTurn * RISK_MEDIUM_FACTOR) {
    return { risk: 'medium', label: `${index} ranked ahead, ${picksUntilMyTurn} picks to go` };
  }
  return { risk: 'low', label: `${index} ranked ahead, should survive` };
}

/**
 * Consensus value on a 0..1 scale, decaying exponentially with the aggregate score.
 *
 * Agg rather than rank, because agg preserves the gaps — ranks 41 and 70 are 29 apart
 * either way, but their agg scores say those 29 places are worth far less than the 29
 * between ranks 1 and 30.
 *
 * Exponential rather than linear: see VALUE_DECAY in config.js. Linear normalisation
 * compresses the entire elite tier into a few percent and lets need outvote talent.
 */
export function baseValueOf(player) {
  return Math.exp(-player.agg / VALUE_DECAY);
}

/**
 * The realistic best I'd still get at this position if I skip it now.
 *
 * Walks the available players at a position in order, weighting each by the chance they
 * are the best survivor: they last, and everyone better is gone.
 *
 * @param {Array<{player: Object, survival: number, baseValue: number}>} atPosition
 * @returns {number}
 */
function expectedBestAtNextPick(atPosition) {
  let allBetterGone = 1;
  let expected = 0;

  for (const entry of atPosition) {
    expected += entry.baseValue * entry.survival * allBetterGone;
    allBetterGone *= 1 - entry.survival;
    if (allBetterGone < 0.001) break;
  }
  return expected;
}

/** Where a player would go if the draft followed consensus exactly. */
export function expectedRound(player, teams) {
  if (!player.rank || !teams) return null;
  return Math.ceil(player.rank / teams);
}

/**
 * Should a 🔒 must-draft player be pinned to the top yet?
 *
 * Two ways in, per the rules set for this: at most one round earlier than where they
 * should go, or once the tier above them is effectively gone by my next turn ("late in
 * the previous tier, early in theirs").
 */
export function mustDraftWindow({ player, teams, currentRound, betterTierCount, picksUntilMyTurn }) {
  const due = expectedRound(player, teams);
  const nearlyDue = due != null && currentRound >= due - MUST_EARLY_ROUNDS;
  const tierBoundary = picksUntilMyTurn != null && betterTierCount <= picksUntilMyTurn;

  if (nearlyDue) return { open: true, reason: `due around R${due}` };
  if (tierBoundary) {
    return { open: true, reason: `only ${betterTierCount} left above tier ${player.tier}` };
  }
  return { open: false, reason: due ? `too early — expected R${due}` : 'too early' };
}

/**
 * Should a 🚫 do-not-draft player resurface?
 *
 * Excluded outright unless they've become value too large to ignore: two full tiers
 * better than the next player, or two rounds past where they should have gone.
 */
export function neverDraftEscape({ player, teams, currentRound, nextBestTier }) {
  const due = expectedRound(player, teams);
  const tierGap = nextBestTier != null ? nextBestTier - player.tier : 0;

  if (tierGap >= NEVER_TIER_GAP) {
    return { escaped: true, reason: `${tierGap} tiers above the next player` };
  }
  if (due != null && currentRound >= due + NEVER_LATE_ROUNDS) {
    return { escaped: true, reason: `${currentRound - due} rounds past R${due}` };
  }
  return { escaped: false, reason: '' };
}

function markMultiplier(mark) {
  if (mark === 'star') return STAR_BOOST;
  if (mark === 'flag') return FLAG_PENALTY;
  return 1;
}

/**
 * @param {Object} input
 * @param {Array} input.available         Ranked players still undrafted, best first.
 * @param {Record<string, number>} input.needScores
 * @param {number|null} input.picksUntilMyTurn
 * @param {Set<string>} input.starred
 * @param {Set<string>} input.flagged
 * @returns {{shortlist: Candidate[], bestOverall: Candidate|null, bestByPosition: Record<string, Candidate>, dontLetSlip: Candidate[], atRisk: Candidate[]}}
 */
export function recommend({
  available,
  needScores,
  picksUntilMyTurn,
  marks = new Map(),
  market = { live: false, upcoming: [] },
  teams = 8,
  currentRound = 1,
  unknownReason,
}) {
  if (available.length === 0) {
    return {
      shortlist: [], mustDraft: [], bestOverall: null, bestByPosition: {}, atRisk: [], dontLetSlip: [],
    };
  }

  // Index within position drives both survival and the drop-off walk, so build it once.
  const seenAtPosition = {};
  const enriched = available.map((player, index) => {
    const rankWithinPosition = seenAtPosition[player.pos] ?? 0;
    seenAtPosition[player.pos] = rankWithinPosition + 1;

    return {
      player,
      index,
      rankWithinPosition,
      baseValue: baseValueOf(player),
      survival: survivalProbability({ player, rankWithinPosition, market }),
    };
  });

  // What I'd realistically still get at each position next time round.
  const byPosition = {};
  for (const entry of enriched) {
    (byPosition[entry.player.pos] ??= []).push(entry);
  }
  const fallbackValue = Object.fromEntries(
    Object.entries(byPosition).map(([pos, entries]) => [pos, expectedBestAtNextPick(entries)]),
  );

  const maxNeed = Math.max(0, ...Object.values(needScores ?? {}));

  const candidates = [];
  const excluded = [];

  for (const entry of enriched) {
    const { player } = entry;
    const mark = marks.get(player.playerId) ?? '';
    const { risk, label } = survivalRisk(entry.index, picksUntilMyTurn, unknownReason);

    if (mark === 'never') {
      // "The next player" means the best available other than this one. Comparing
      // against available[0] makes the rule unreachable, since that is this player
      // whenever they top the board and is always at least as good otherwise.
      const nextBest = entry.index === 0 ? available[1] : available[0];
      const escape = neverDraftEscape({
        player, teams, currentRound, nextBestTier: nextBest?.tier ?? null,
      });
      if (!escape.escaped) {
        excluded.push({ player, reason: escape.reason });
        continue;
      }
      entry.escapeReason = escape.reason;
    }

    // Need is normalised against the most-needed position, so NEED_WEIGHT means what it
    // says: the multiplier runs 1..1+NEED_WEIGHT. Feeding raw need in gives a swing of
    // up to 3.2x, which buries the second-best player in the draft under a positional
    // preference on an empty roster.
    const need = maxNeed > 0 ? (needScores[player.pos] ?? 0) / maxNeed : 0;
    const dropOff = entry.baseValue - (fallbackValue[player.pos] ?? 0);
    const score = (entry.baseValue + DROPOFF_WEIGHT * dropOff)
      * (1 + NEED_WEIGHT * need)
      * markMultiplier(mark);

    candidates.push({
      ...entry,
      mark,
      value: Number(score.toFixed(4)),
      dropOff: Number(dropOff.toFixed(4)),
      risk,
      riskLabel: label,
      variance: varianceOf(player, HIGH_VARIANCE_SPREAD),
      starred: mark === 'star',
      reasons: buildReasons({ entry, need, dropOff, mark, market }),
    });
  }

  const shortlist = [...candidates].sort((a, b) => b.value - a.value);

  // 🔒 must-draft players are pinned once their window opens — but only then, so the
  // engine never pushes me to reach more than a round early.
  const mustDraft = [];
  for (const candidate of candidates) {
    if (candidate.mark !== 'must') continue;
    const betterTierCount = available.filter((p) => p.tier < candidate.player.tier).length;
    const window = mustDraftWindow({
      player: candidate.player,
      teams,
      currentRound,
      betterTierCount,
      picksUntilMyTurn,
    });
    candidate.mustWindow = window;
    if (window.open) mustDraft.push(candidate);
  }
  mustDraft.sort((a, b) => a.survival - b.survival);

  const bestByPosition = {};
  for (const c of shortlist) {
    if (!bestByPosition[c.player.pos]) bestByPosition[c.player.pos] = c;
  }

  const atRisk = candidates.filter((c) => c.risk === 'high');

  return {
    shortlist,
    mustDraft,
    excluded,
    bestOverall: mustDraft[0] ?? shortlist[0] ?? null,
    bestByPosition,
    atRisk,
    // The actionable signal: players I've marked that probably won't last.
    dontLetSlip: atRisk.filter((c) => c.mark === 'star' || c.mark === 'must'),
  };
}

/** Short phrases explaining a placement — shown per row, because an unexplained score is noise. */
function buildReasons({ entry, need, dropOff, mark, market }) {
  const reasons = [];
  const { player } = entry;

  if (need > 0.15) reasons.push(`${player.pos} need ${Math.round(need * 100)}%`);
  if (market.live) reasons.push(`${Math.round(entry.survival * 100)}% survives`);
  if (dropOff > 0.06) reasons.push(`steep drop-off at ${player.pos}`);
  if (entry.escapeReason) reasons.push(`normally excluded, but ${entry.escapeReason}`);
  if (mark === 'flag') reasons.push('flagged — demoted');
  reasons.push(`tier ${player.tier}`);

  return reasons;
}

/**
 * The final pick with an empty GK slot: replace the shortlist with goalkeepers only.
 *
 * A legal starting XI needs a keeper and there is no next pick to fix it, so outfielders
 * are suppressed entirely rather than merely outranked. Waiting this long is free —
 * ~122 keepers exist at EPL clubs and the league consumes at most 8.
 *
 * @param {Object} result        The result from recommend(), mutated in place.
 * @param {Array} goalkeepers    From goalkeeperOptions(), already ordered.
 * @param {Map<string, string>} marks
 * @returns {Object} the same result
 */
export function forceGoalkeeperPick(result, goalkeepers, marks = new Map(), limit = 15) {
  result.forcedGoalkeeper = true;
  result.mustDraft = [];
  result.shortlist = goalkeepers.slice(0, limit).map((gk) => ({
    player: { ...gk, tier: null, rank: null },
    value: 0,
    baseValue: 0,
    dropOff: 0,
    survival: 1,
    index: 0,
    risk: 'low',
    riskLabel: 'last pick — keeper required',
    mark: marks.get(gk.playerId) ?? '',
    variance: { level: 'unknown', label: 'unranked' },
    reasons: ['last pick', 'GK required for a legal XI'],
  }));
  result.bestOverall = result.shortlist[0] ?? null;
  result.bestByPosition = result.shortlist.length ? { GK: result.shortlist[0] } : {};
  return result;
}

/**
 * Positions I still need where the ranked pool is nearly or fully out of stock.
 * @param {Array} available
 * @param {Record<string, number>} needScores
 * @returns {string[]}
 */
export function depletedPositions(available, needScores) {
  return Object.entries(needScores)
    .filter(([pos, score]) => score > 0
      && available.filter((p) => p.pos === pos).length <= ENDGAME_POSITION_THRESHOLD)
    .map(([pos]) => pos);
}

/**
 * Once the ranked pool is nearly exhausted the board would go empty, so fall back to
 * the full Sleeper dictionary filtered to positions still needed. These have no
 * consensus rank and are labelled as such — the tool stops pretending to rank them.
 *
 * @param {Object} input
 * @param {Record<string, any>} input.playersById
 * @param {Set<string>} input.draftedPlayerIds
 * @param {Record<string, number>} input.needScores
 * @param {number} [input.limit]
 * @returns {Array}
 */
export function unrankedFallback({
  playersById, draftedPlayerIds, rankedPlayerIds, positions, needScores, clubs, limit = 60,
}) {
  const wanted = positions ?? Object.entries(needScores ?? {})
    .filter(([, score]) => score > 0)
    .map(([pos]) => pos);
  if (!wanted.length) return [];

  return Object.values(playersById)
    .filter((p) => p && p.player_id
      && !draftedPlayerIds.has(String(p.player_id))
      // Ranked players are already on the board; this list is only what's missing from it.
      && !rankedPlayerIds?.has(String(p.player_id))
      && wanted.includes(p.position)
      && inLeague(p, clubs)
      && p.active !== false)
    // No consensus rank here, so fall back to Sleeper's own search_rank — it puts
    // Haaland at 1 and Palmer at 2, which is a far better ordering than alphabetical.
    .sort((a, b) => wanted.indexOf(a.position) - wanted.indexOf(b.position)
      || searchRank(a) - searchRank(b))
    .slice(0, limit)
    .map((p) => ({
      playerId: String(p.player_id),
      name: (p.full_name || '').trim(),
      team: p.team_abbr ?? '',
      pos: p.position ?? '',
      unranked: true,
    }));
}

/**
 * Sleeper's `clubsoccer:epl` dictionary is not EPL-only — it spans 135 clubs worldwide
 * (Real Madrid, Flamengo, MLS), and every record carries `competitions: ["epl", ...]`,
 * so that field can't be filtered on either. Nothing in the data marks a club as
 * currently in the Premier League.
 *
 * So league membership is inferred: the clubs represented in the consensus rankings,
 * plus any club that shows up in an actual pick. That covers 19 of 20 clubs from the
 * start and self-corrects the moment the 20th is drafted from.
 *
 * @param {Array} ranked
 * @param {Array} picks
 * @returns {Set<string>}
 */
export function leagueClubs(ranked, picks = []) {
  const clubs = new Set();
  for (const player of ranked) if (player.team) clubs.add(player.team);
  for (const pick of picks) if (pick.team) clubs.add(pick.team);
  return clubs;
}

function inLeague(player, clubs) {
  if (!player.team_abbr) return false;
  return !clubs || clubs.size === 0 || clubs.has(player.team_abbr);
}

/** Sleeper's popularity ordering. Absent for ~40% of players, who sort last. */
function searchRank(player) {
  return player.search_rank ?? Number.MAX_SAFE_INTEGER;
}

/**
 * Goalkeepers, which the consensus CSV doesn't cover at all. Listed so the GK slot can
 * be filled without leaving the page — explicitly not ranked, because there's no data
 * behind any order we'd put them in.
 */
export function goalkeeperOptions({ playersById, draftedPlayerIds, clubs, limit = 40 }) {
  return buildGoalkeeperPool(playersById, clubs)
    .filter((gk) => !draftedPlayerIds.has(gk.playerId))
    .slice(0, limit);
}

/**
 * Scanning all 1817 players and sorting them on every poll is wasted work — the pool
 * only changes when the club set does, which is at most once per draft. Cached on that.
 */
let goalkeeperCache = { clubsKey: null, pool: [] };

export function buildGoalkeeperPool(playersById, clubs) {
  const clubsKey = [...(clubs ?? [])].sort().join(',');
  if (goalkeeperCache.clubsKey === clubsKey) return goalkeeperCache.pool;

  const pool = Object.values(playersById)
    .filter((p) => p && p.position === 'GK' && p.active !== false && inLeague(p, clubs))
    .sort((a, b) => searchRank(a) - searchRank(b))
    .map((p) => ({
      playerId: String(p.player_id),
      name: (p.full_name || '').trim(),
      team: p.team_abbr,
      pos: 'GK',
      unranked: true,
    }));

  goalkeeperCache = { clubsKey, pool };
  return pool;
}
