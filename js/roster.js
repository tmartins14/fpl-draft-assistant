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
 * Assign drafted players to starting slots, most-constrained slot first.
 *
 * Order matters: if a midfielder were allowed to take FMD_FLEX while a dedicated M slot
 * sat empty, the need panel would under-report the need for forwards. So each player
 * takes the narrowest slot they qualify for, and players with fewer eligible slots are
 * placed before players with more.
 *
 * @param {Array<{position: string}>} players
 * @param {string[]} starterSlots
 * @returns {{slots: SlotState[], bench: Object[]}}
 */
export function fillSlots(players, starterSlots) {
  const slots = starterSlots.map((slot) => ({
    slot,
    eligible: SLOT_ELIGIBILITY[slot] ?? [slot],
    filledBy: null,
  }));

  const ordered = [...players].sort(
    (a, b) => eligibleSlotCount(a, slots) - eligibleSlotCount(b, slots),
  );

  const bench = [];
  for (const player of ordered) {
    const candidates = slots
      .filter((s) => !s.filledBy && s.eligible.includes(player.position))
      .sort((a, b) => a.eligible.length - b.eligible.length);

    if (candidates.length) candidates[0].filledBy = player;
    else bench.push(player);
  }

  return { slots, bench };
}

function eligibleSlotCount(player, slots) {
  return slots.filter((s) => s.eligible.includes(player.position)).length;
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
