/**
 * The market: what the other seven teams are doing, and what that means for who
 * survives to my next pick.
 *
 * v1's risk model was `index < picksUntilMyTurn` — position-blind counting. It couldn't
 * tell you that three of the five teams picking before you all need a defender. This
 * module answers that, using data already on hand: every team's roster comes from
 * `indexPicks`, and `computeNeeds` is a pure function of a roster, so it runs for
 * opponents unchanged.
 *
 * @typedef {Object} MarketModel
 * @property {boolean} live            False before any picks — callers fall back to counting.
 * @property {Array<{pickNo: number, rosterId: number|null, demand: Record<string, number>}>} upcoming
 * @property {Record<string, number>} runRates     Positional share of the last N picks.
 * @property {number} sampleSize
 */

import { MARKET_BLEND, RUN_WINDOW, WITHIN_POSITION_DECAY } from './config.js';
import { slotForPick } from './draftState.js';
import { computeNeeds, needScoreByPosition } from './roster.js';

const POSITIONS = ['GK', 'D', 'M', 'F'];

/**
 * Map draft slot to roster id from the picks themselves.
 *
 * `draft.slot_to_roster_id` is a placeholder identity map until the draft starts, so
 * trusting it pre-draft yields confidently wrong opponents. Every pick carries both
 * `draft_slot` and `roster_id`, which is ground truth the moment anyone picks.
 *
 * @param {Array} picks
 * @param {Object} draft
 * @returns {Map<number, number>}
 */
export function slotToRoster(picks, draft) {
  const map = new Map();
  for (const pick of picks) {
    if (pick.draft_slot != null && pick.roster_id != null) {
      map.set(Number(pick.draft_slot), Number(pick.roster_id));
    }
  }
  // Only fall back once the order is real — see the note above.
  if (map.size === 0 && draft?.draft_order && draft?.slot_to_roster_id) {
    for (const [slot, rosterId] of Object.entries(draft.slot_to_roster_id)) {
      map.set(Number(slot), Number(rosterId));
    }
  }
  return map;
}

/**
 * Positional share of the last `window` picks — a run in progress, which need-modelling
 * alone would miss because it reflects intent the rosters haven't caught up to yet.
 *
 * @param {Array} picks  Resolved picks, newest last.
 * @param {number} window
 * @returns {{rates: Record<string, number>, sampleSize: number}}
 */
export function positionRunRates(picks, window = RUN_WINDOW) {
  const recent = picks.slice(-window).filter((p) => p.position);
  const rates = Object.fromEntries(POSITIONS.map((pos) => [pos, 0]));
  if (recent.length === 0) return { rates, sampleSize: 0 };

  for (const pick of recent) {
    if (rates[pick.position] != null) rates[pick.position] += 1;
  }
  for (const pos of POSITIONS) rates[pos] /= recent.length;
  return { rates, sampleSize: recent.length };
}

/**
 * Turn a team's needs into a probability distribution over which position they take.
 * Softmax-style: proportional to need, so a team needing 3 D and 1 M mostly takes D.
 */
function demandFromNeeds(needScores) {
  const total = POSITIONS.reduce((sum, pos) => sum + Math.max(0, needScores[pos] ?? 0), 0);
  if (total <= 0) {
    return Object.fromEntries(POSITIONS.map((pos) => [pos, 1 / POSITIONS.length]));
  }
  return Object.fromEntries(
    POSITIONS.map((pos) => [pos, Math.max(0, needScores[pos] ?? 0) / total]),
  );
}

/**
 * Blend what a team *needs* with what the league is *actually doing*. Needs alone miss a
 * run; run rates alone miss that a team has already filled that position.
 */
function blend(needDemand, runRates, sampleSize) {
  // With few picks on the board the run rate is noise, so lean on needs until it settles.
  const weight = sampleSize >= 4 ? MARKET_BLEND : 0;
  return Object.fromEntries(POSITIONS.map((pos) => [
    pos,
    (1 - weight) * (needDemand[pos] ?? 0) + weight * (runRates[pos] ?? 0),
  ]));
}

/**
 * Build the model for the picks between now and my next turn.
 *
 * @param {Object} input
 * @param {Object} input.draftState
 * @param {Array} input.picks               Resolved picks (from indexPicks).
 * @param {Map<number, Array>} input.byRosterId
 * @param {Object} input.draft
 * @param {string[]} input.rosterPositions
 * @returns {MarketModel}
 */
export function buildMarket({ draftState, picks, byRosterId, draft, rosterPositions }) {
  const { rates, sampleSize } = positionRunRates(picks);
  const slots = slotToRoster(picks, draft);

  const nextMyPick = draftState.myUpcomingPicks[0];
  if (!nextMyPick || picks.length === 0) {
    return { live: false, upcoming: [], runRates: rates, sampleSize };
  }

  const rounds = Number(draft?.settings?.rounds) || 0;
  const upcoming = [];

  for (let pickNo = draftState.currentPickNo; pickNo < nextMyPick; pickNo += 1) {
    const slot = slotForPick(pickNo, draftState.teams);
    const rosterId = slots.get(slot) ?? null;
    const roster = (byRosterId.get(rosterId) ?? []).map((p) => ({ position: p.position }));

    const needs = computeNeeds({
      roster,
      rosterPositions,
      picksRemaining: Math.max(1, rounds - roster.length),
    });

    upcoming.push({
      pickNo,
      rosterId,
      demand: blend(demandFromNeeds(needScoreByPosition(needs.needs)), rates, sampleSize),
    });
  }

  return { live: upcoming.length > 0, upcoming, runRates: rates, sampleSize };
}

/**
 * Probability a player is still there at my next pick.
 *
 * For each intervening pick: P(taken) = P(that team takes this position) x P(this
 * player is the one they take within it). The within-position term decays with how many
 * better players at that position are still available — the best one goes first.
 *
 * Simplification, deliberate and worth naming: intervening picks are treated as
 * independent, so the pool is never re-drawn between them. That slightly overstates
 * survival for deeper players. Modelling the joint distribution properly would cost the
 * one thing this tool cannot spend — the ability to explain a number while the clock runs.
 *
 * @param {Object} input
 * @param {Object} input.player
 * @param {number} input.rankWithinPosition  0-based index among available at their position.
 * @param {MarketModel} input.market
 * @returns {number} 0..1
 */
export function survivalProbability({ player, rankWithinPosition, market }) {
  if (!market.live) return 1;

  // Geometric distribution over *which* player at the position gets taken. The (1 - d)
  // factor is what makes these weights sum to 1: without it they sum to 1/(1-d) — 1.8 at
  // d = 0.45 — so every player's chance of being taken is inflated by 80% and the top
  // defender reads as 4% to survive six picks when the honest number is nearer 20%.
  const withinPosition = (1 - WITHIN_POSITION_DECAY) * WITHIN_POSITION_DECAY ** rankWithinPosition;
  let survives = 1;

  for (const pick of market.upcoming) {
    const takenHere = Math.min(1, (pick.demand[player.pos] ?? 0) * withinPosition);
    survives *= 1 - takenHere;
  }
  return survives;
}

/**
 * Which positions the teams ahead of me most want — the Market panel's content, and the
 * sentence I'd say out loud: "three of the five teams before you need a defender".
 * @param {MarketModel} market
 * @returns {Array<{pos: string, share: number}>}
 */
export function demandAhead(market) {
  const totals = Object.fromEntries(POSITIONS.map((pos) => [pos, 0]));
  for (const pick of market.upcoming) {
    for (const pos of POSITIONS) totals[pos] += pick.demand[pos] ?? 0;
  }
  const count = Math.max(1, market.upcoming.length);
  return POSITIONS
    .map((pos) => ({ pos, share: totals[pos] / count }))
    .sort((a, b) => b.share - a.share);
}
