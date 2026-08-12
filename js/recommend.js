/**
 * Recommendation engine v1.
 *
 * A heuristic, deliberately not a model: every number here should be explainable out
 * loud while the clock runs. Two inputs combine — how badly I need a position, and how
 * likely a player is to be gone before I pick again.
 *
 * No opponent modelling and no learning from this league's tendencies. If it's wrong in
 * practice that's a v2 problem.
 *
 * @typedef {Object} Candidate
 * @property {Object} player      Ranked CSV player, joined to Sleeper identity.
 * @property {number} value       Need-weighted score; the shortlist sort key.
 * @property {'high'|'medium'|'low'} risk
 * @property {string} riskLabel
 * @property {{level: string, label: string}} variance
 */

import {
  ENDGAME_POSITION_THRESHOLD,
  HIGH_VARIANCE_SPREAD,
  NEED_WEIGHT,
  RISK_MEDIUM_FACTOR,
} from './config.js';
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
 * Need-weighted value. Lower agg is better, so it's inverted into a descending score
 * and then lifted by the need for that player's position.
 */
function candidateValue(player, needScore, poolSize) {
  const base = (poolSize - rankIndexOf(player, poolSize)) / poolSize;
  return Number((base * (1 + NEED_WEIGHT * needScore)).toFixed(4));
}

function rankIndexOf(player, poolSize) {
  return Math.min(player.rank ?? poolSize, poolSize);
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
export function recommend({ available, needScores, picksUntilMyTurn, starred, flagged, unknownReason }) {
  const poolSize = Math.max(available.length, 1);

  const candidates = available.map((player, index) => {
    const { risk, label } = survivalRisk(index, picksUntilMyTurn, unknownReason);
    return {
      player,
      index,
      value: candidateValue(player, needScores[player.pos] ?? 0, poolSize),
      risk,
      riskLabel: label,
      variance: varianceOf(player, HIGH_VARIANCE_SPREAD),
      starred: starred.has(player.playerId),
    };
  });

  const eligible = candidates.filter((c) => !flagged.has(c.player.playerId));
  const shortlist = [...eligible].sort((a, b) => b.value - a.value);

  const bestByPosition = {};
  for (const c of eligible) {
    if (!bestByPosition[c.player.pos]) bestByPosition[c.player.pos] = c;
  }

  const atRisk = eligible.filter((c) => c.risk === 'high');

  return {
    shortlist,
    bestOverall: eligible[0] ?? null,
    bestByPosition,
    atRisk,
    // The actionable signal: players I've marked that probably won't last.
    dontLetSlip: atRisk.filter((c) => c.starred),
  };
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
