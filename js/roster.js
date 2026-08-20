/**
 * Roster construction and positional need.
 *
 * This league's roster_positions is:
 *   F, M, M, M, D, D, D, GK, FM_FLEX, MD_FLEX, FMD_FLEX, BN x6
 *
 * Three *distinct* flex types, so eligibility can't be collapsed into one bucket: a
 * forward can fill FM_FLEX or FMD_FLEX but never MD_FLEX.
 *
 * @typedef {Object} SlotState
 * @property {string} slot        GK | D | M | F | FM_FLEX | MD_FLEX | FMD_FLEX
 * @property {string[]} eligible
 * @property {Object|null} filledBy
 *
 * @typedef {Object} PositionNeed
 * @property {string} pos
 * @property {number} dedicatedRemaining  Unfilled slots only this position can fill.
 * @property {number} flexRemaining       Unfilled flex slots this position is eligible for.
 * @property {number} required
 * @property {number} filled
 * @property {number} score               0-1+, higher is more urgent.
 */

import { BENCH_SLOT, DEFER_GK, SLOT_ELIGIBILITY } from './config.js';

const POSITIONS = ['GK', 'D', 'M', 'F'];

/**
 * @param {string[]} rosterPositions
 * @returns {{starterSlots: string[], benchCount: number}}
 */
export function parseRosterPositions(rosterPositions = []) {
  const starterSlots = rosterPositions.filter((slot) => slot !== BENCH_SLOT);
  const benchCount = rosterPositions.length - starterSlots.length;
  return { starterSlots, benchCount };
}

/**
 * Assign drafted players to starting slots: each player takes the narrowest open slot
 * they qualify for, processed in the order given — which for every real caller is
 * ascending pick number, i.e. draft order.
 *
 * Draft order matters as the processing order, not just narrowness: an earlier version
 * of this sorted players by how many slots they were eligible for ("most constrained
 * first"), which quietly broke once dual-eligible players entered the picture. A player
 * eligible for both D and M (Sleeper's `fantasy_positions`, e.g. Szoboszlai) is
 * eligible for *more* slots than any single-position player — dedicated D, dedicated M,
 * and every flex that includes either — so an eligibility-count sort always pushed them
 * to the back of the queue and let single-position bench filler claim the flex slots
 * ahead of them, regardless of how good they were. Processing strictly in draft order
 * instead means the best player at a contested slot — the one taken earliest — wins it,
 * which is what an actual manager would do, and it still fills narrow dedicated slots
 * before flex ones because that choice is made fresh for each player as their turn
 * comes up.
 *
 * `positions` carries Sleeper's dual-eligibility array when available; callers that
 * only ever knew a single `position` still work unchanged.
 *
 * @param {Array<{position: string, positions?: string[]}>} players  In draft order.
 * @param {string[]} starterSlots
 * @returns {{slots: SlotState[], bench: Object[]}}
 */
export function fillSlots(players, starterSlots) {
  const slots = starterSlots.map((slot) => ({
    slot,
    eligible: SLOT_ELIGIBILITY[slot] ?? [slot],
    filledBy: null,
  }));

  const bench = [];
  for (const player of players) {
    const positions = eligiblePositionsOf(player);
    const candidates = slots
      .filter((s) => !s.filledBy && s.eligible.some((p) => positions.includes(p)))
      .sort((a, b) => a.eligible.length - b.eligible.length);

    if (candidates.length) candidates[0].filledBy = player;
    else bench.push(player);
  }

  return { slots, bench };
}

/** `positions` (dual-eligible) wins when present; a plain single `position` still works. */
function eligiblePositionsOf(player) {
  return player.positions?.length ? player.positions : [player.position].filter(Boolean);
}

/**
 * Need per position, given what's already on the roster.
 *
 * A dedicated unfilled slot counts fully; a flex slot counts fractionally, split across
 * the positions that could fill it, because it's only partly a need for any one of them.
 * Urgency then scales up as the bench shrinks — with picks running out, an unfilled
 * starting slot gets harder to fix.
 *
 * @param {{roster: Array, rosterPositions: string[], picksRemaining: number}} input
 * @returns {{needs: PositionNeed[], slots: SlotState[], bench: Object[], benchCount: number}}
 */
export function computeNeeds({ roster, rosterPositions, picksRemaining, deferGoalkeeper = DEFER_GK }) {
  const { starterSlots, benchCount } = parseRosterPositions(rosterPositions);
  const { slots, bench } = fillSlots(roster, starterSlots);

  const openSlots = slots.filter((s) => !s.filledBy);
  const starterSlotsRemaining = openSlots.length;

  // GK is held at zero until the final pick — see DEFER_GK. The slot stays visible in
  // `slots`, it just stops competing with decisions that actually matter.
  const gkDeferred = deferGoalkeeper && picksRemaining > 1;

  // As remaining picks approach remaining starting slots, every open slot is urgent.
  const slack = Math.max(0, picksRemaining - starterSlotsRemaining);
  const pressure = 1 + 1 / (1 + slack);

  const needs = POSITIONS.map((pos) => {
    const dedicatedRemaining = openSlots.filter(
      (s) => s.eligible.length === 1 && s.eligible[0] === pos,
    ).length;

    const flexRemaining = openSlots
      .filter((s) => s.eligible.length > 1 && s.eligible.includes(pos))
      .reduce((sum, s) => sum + 1 / s.eligible.length, 0);

    const required = slots.filter((s) => s.eligible.includes(pos)).length;
    const filled = slots.filter((s) => s.filledBy?.position === pos).length;

    const raw = dedicatedRemaining + flexRemaining;
    const deferred = pos === 'GK' && gkDeferred;
    return {
      pos,
      dedicatedRemaining,
      flexRemaining: Number(flexRemaining.toFixed(2)),
      required,
      filled,
      deferred,
      score: deferred ? 0 : Number((raw * pressure).toFixed(3)),
    };
  });

  const goalkeeperFilled = slots.some((s) => s.slot === 'GK' && s.filledBy);

  return {
    needs,
    slots,
    bench,
    benchCount,
    // Never report negative free slots. Overflow is real and means the roster is
    // illegal — players spilled onto the bench because a starting slot went unfilled,
    // which is exactly what happens if the draft ends with no goalkeeper.
    benchRemaining: Math.max(0, benchCount - bench.length),
    benchOverflow: Math.max(0, bench.length - benchCount),
    gkDeferred,
    goalkeeperFilled,
    // The final pick with an empty GK slot is forced: a legal XI needs a keeper and
    // there is no next pick to fix it.
    goalkeeperForced: !goalkeeperFilled && picksRemaining <= 1,
  };
}

/**
 * @param {PositionNeed[]} needs
 * @returns {Record<string, number>}
 */
export function needScoreByPosition(needs) {
  return Object.fromEntries(needs.map((n) => [n.pos, n.score]));
}
