/**
 * Post-draft recap: grades, positional strength, steals/reaches, projected records.
 *
 * All of it is computed from the draft's own pick feed (`byRosterId` from
 * `indexPicks`, js/draftState.js) rather than live league rosters — the league is
 * `in_season` once the draft ends, so live rosters can already reflect trades or
 * waiver moves, which would silently corrupt a grade of the *draft*. Trash-talk prose
 * is hand-written separately (content/draft-analysis.json) against these numbers, not
 * generated here — this module only ever produces numbers and labels.
 *
 * @typedef {Object} TeamRoster
 * @property {number} rosterId
 * @property {Array} starters   Pick entries (js/draftState.js indexPicks shape) assigned a slot.
 * @property {Array} bench      Pick entries that spilled past the starting XI.
 *
 * @typedef {Object} TeamAnalysis
 * @property {number} rosterId
 * @property {number} score
 * @property {string} grade
 * @property {{wins: number, losses: number}} record
 * @property {Record<string, {value: number, leagueRank: number}>} positionStrength
 * @property {Object|null} steal   Best (pickNo - rank) delta on this team, or null.
 * @property {Object|null} reach   Worst delta on this team, or null.
 * @property {Array} picks         Every pick this team made, in draft order.
 */

import { BENCH_WEIGHT, GRADE_CURVE, RECORD_STEEPNESS, SEASON_GAMES } from './config.js';
import { fillSlots, parseRosterPositions } from './roster.js';
import { baseValueOf } from './recommend.js';

const POSITIONS = ['GK', 'D', 'M', 'F'];

/**
 * Split every team's draft picks into starters and bench, same slot-filling rule the
 * live board uses (js/roster.js fillSlots — narrowest-eligible-slot-first).
 * @param {Map<number, Array>} byRosterId
 * @param {string[]} rosterPositions
 * @returns {Map<number, TeamRoster>}
 */
export function teamsFromPicks(byRosterId, rosterPositions) {
  const { starterSlots } = parseRosterPositions(rosterPositions);
  const teams = new Map();

  for (const [rosterId, picks] of byRosterId) {
    const { slots, bench } = fillSlots(picks, starterSlots);
    // Dedicated slots (eligible.length 1) pin down which position a dual-eligible
    // starter (e.g. Szoboszlai, D/M) is actually contributing to; a flex slot doesn't
    // decide that, so it falls back to their primary Sleeper position.
    const starters = slots.filter((s) => s.filledBy).map((s) => ({
      ...s.filledBy,
      slotPosition: s.eligible.length === 1 ? s.eligible[0] : s.filledBy.position,
    }));
    teams.set(rosterId, { rosterId, starters, bench });
  }
  return teams;
}

/** A pick's ranked consensus value, or 0 for anything unranked (all GKs, by design). */
function valueOf(pick) {
  return pick.ranked ? baseValueOf(pick.ranked) : 0;
}

/**
 * Starters grouped by the position they're actually contributing at — the dedicated
 * slot they fill (`slotPosition`, see teamsFromPicks) rather than always their primary
 * Sleeper position, since a dual-eligible starter placed in your D slot is playing
 * defense for you regardless of what position he's normally listed at — summed value,
 * and where that lands among the league at the position.
 * @param {Map<number, TeamRoster>} teams
 * @returns {Map<number, Record<string, {value: number, leagueRank: number}>>}
 */
export function positionStrength(teams) {
  const totals = new Map(); // rosterId -> pos -> value
  for (const [rosterId, { starters }] of teams) {
    const byPos = Object.fromEntries(POSITIONS.map((p) => [p, 0]));
    for (const player of starters) {
      const attributed = player.slotPosition ?? player.position;
      if (byPos[attributed] != null) byPos[attributed] += valueOf(player);
    }
    totals.set(rosterId, byPos);
  }

  const result = new Map([...totals.keys()].map((id) => [id, {}]));
  for (const pos of POSITIONS) {
    const ranked = [...totals.entries()]
      .map(([rosterId, byPos]) => ({ rosterId, value: byPos[pos] }))
      .sort((a, b) => b.value - a.value);
    ranked.forEach(({ rosterId, value }, i) => {
      result.get(rosterId)[pos] = { value: Number(value.toFixed(3)), leagueRank: i + 1 };
    });
  }
  return result;
}

/**
 * Composite team strength: starters (GK excluded — never ranked, so never a signal)
 * plus a fraction of bench value as depth cover.
 * @param {TeamRoster} team
 * @returns {number}
 */
export function teamScore({ starters, bench }) {
  const starterValue = starters
    .filter((p) => p.position !== 'GK')
    .reduce((sum, p) => sum + valueOf(p), 0);
  const benchValue = bench.reduce((sum, p) => sum + valueOf(p), 0);
  return starterValue + BENCH_WEIGHT * benchValue;
}

/**
 * Curve the league's own 8 teams onto a fixed grade scale — 1st is always A+, 8th is
 * always F, regardless of how close the league actually is. That's what makes "worse
 * team, more trash talk" a guarantee rather than a hope: an absolute bar could grade a
 * tight league as eight B-minuses and leave nothing to talk trash about.
 * @param {Array<{rosterId: number, score: number}>} scored
 * @returns {Map<number, string>}
 */
export function gradeTeams(scored) {
  const ranked = [...scored].sort((a, b) => b.score - a.score);
  const grades = new Map();
  ranked.forEach((team, i) => {
    grades.set(team.rosterId, GRADE_CURVE[Math.min(i, GRADE_CURVE.length - 1)]);
  });
  return grades;
}

/**
 * Projected season record out of SEASON_GAMES (38, matching a full EPL season).
 *
 * Not a schedule simulation — there's no fixture list to simulate. Each team's score is
 * z-scored against the league and pushed through a logistic curve centred on a .500
 * win rate, so the whole league's win totals land close to a zero-sum 19-per-team
 * average, same as a real head-to-head table has to. It's a projection for bragging
 * rights, not a forecast — the copy says so.
 * @param {Array<{rosterId: number, score: number}>} scored
 * @returns {Map<number, {wins: number, losses: number}>}
 */
export function projectedRecord(scored) {
  const values = scored.map((t) => t.score);
  const mean = values.reduce((s, v) => s + v, 0) / (values.length || 1);
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (values.length || 1);
  const stdev = Math.sqrt(variance) || 1;

  const records = new Map();
  for (const team of scored) {
    const z = (team.score - mean) / stdev;
    const winPct = 1 / (1 + Math.exp(-RECORD_STEEPNESS * z));
    const wins = Math.round(winPct * SEASON_GAMES);
    records.set(team.rosterId, { wins, losses: SEASON_GAMES - wins });
  }
  return records;
}

/**
 * Every ranked pick's value-over-slot: positive means it fell to them (a steal),
 * negative means they jumped the board for it (a reach). Unranked picks (GK, or any
 * outfield player outside the top 150) are skipped — there's no baseline to compare
 * against, the same stance the live board already takes on goalkeepers.
 * @param {Array} picks  Flat list across every team, each with pickNo/ranked/rosterId.
 * @returns {Array<{rosterId: number, name: string, pickNo: number, rank: number, delta: number}>}
 */
export function stealsAndReaches(picks) {
  return picks
    .filter((p) => p.ranked)
    .map((p) => ({
      rosterId: p.rosterId,
      name: p.name,
      pickNo: p.pickNo,
      round: p.round,
      rank: p.ranked.rank,
      delta: p.pickNo - p.ranked.rank,
    }));
}

/**
 * Best steal and reach for one team out of the league-wide candidate list.
 * @param {Array} candidates  stealsAndReaches() output.
 * @param {number} rosterId
 * @returns {{steal: Object|null, reach: Object|null}}
 */
export function teamStealAndReach(candidates, rosterId) {
  const mine = candidates.filter((c) => c.rosterId === rosterId);
  if (!mine.length) return { steal: null, reach: null };
  const steal = mine.reduce((best, c) => (c.delta > best.delta ? c : best));
  const reach = mine.reduce((worst, c) => (c.delta < worst.delta ? c : worst));
  return { steal, reach };
}

/**
 * Run the whole recap for a completed draft.
 * @param {{byRosterId: Map<number, Array>, rosterPositions: string[]}} input
 * @returns {{teams: TeamAnalysis[], draftSteal: Object|null, draftReach: Object|null}}
 */
export function analyzeDraft({ byRosterId, rosterPositions }) {
  const teams = teamsFromPicks(byRosterId, rosterPositions);
  const scored = [...teams.values()].map((t) => ({ rosterId: t.rosterId, score: teamScore(t) }));
  const grades = gradeTeams(scored);
  const records = projectedRecord(scored);
  const strengths = positionStrength(teams);

  const allPicks = [...byRosterId.values()].flat();
  const candidates = stealsAndReaches(allPicks);
  const draftSteal = candidates.length
    ? candidates.reduce((best, c) => (c.delta > best.delta ? c : best))
    : null;
  const draftReach = candidates.length
    ? candidates.reduce((worst, c) => (c.delta < worst.delta ? c : worst))
    : null;

  const scoreByRoster = new Map(scored.map((t) => [t.rosterId, t.score]));

  const teamResults = [...teams.keys()].map((rosterId) => {
    const { steal, reach } = teamStealAndReach(candidates, rosterId);
    // Draft order, not roster order — this is what a "clicked" team card expands to.
    const picks = [...(byRosterId.get(rosterId) ?? [])].sort((a, b) => a.pickNo - b.pickNo);
    return {
      rosterId,
      score: Number((scoreByRoster.get(rosterId) ?? 0).toFixed(3)),
      grade: grades.get(rosterId),
      record: records.get(rosterId),
      positionStrength: strengths.get(rosterId),
      steal,
      reach,
      picks,
    };
  });
  teamResults.sort((a, b) => b.score - a.score);

  return { teams: teamResults, draftSteal, draftReach };
}
