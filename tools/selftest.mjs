#!/usr/bin/env node
/**
 * Self-test for the pure logic — snake math, rankings parsing, need model, engine.
 *
 * No network and no DOM, so it runs in a second: `node tools/selftest.mjs`.
 * The parts it can't cover (live polling, rendering) are exercised via ?replay=1.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { TIER_COUNT } from '../js/config.js';
import { computeDraftState, picksForSlot, slotForPick } from '../js/draftState.js';
import { parseRankings, varianceOf } from '../js/rankings.js';
import { computeNeeds } from '../js/roster.js';
import {
  depletedPositions, expectedRound, forceGoalkeeperPick, mustDraftWindow, neverDraftEscape,
  recommend, survivalRisk,
} from '../js/recommend.js';
import { positionRunRates, slotToRoster, survivalProbability } from '../js/market.js';
import { normalizeName } from '../js/matching.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEAMS = 8;
const ROUNDS = 17;
const ROSTER_POSITIONS = ['F', 'M', 'M', 'M', 'D', 'D', 'D', 'GK',
  'FM_FLEX', 'MD_FLEX', 'FMD_FLEX', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN'];

let passed = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) passed += 1;
  else failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

/* ---------- snake draft math ---------- */

const everyPick = [];
for (let slot = 1; slot <= TEAMS; slot += 1) everyPick.push(...picksForSlot(slot, TEAMS, ROUNDS));
check('every pick belongs to exactly one slot',
  everyPick.length === 136 && new Set(everyPick).size === 136);
check('odd rounds run forwards', slotForPick(1, TEAMS) === 1 && slotForPick(8, TEAMS) === 8);
check('even rounds run backwards', slotForPick(9, TEAMS) === 8 && slotForPick(16, TEAMS) === 1);
check('round 3 turns forwards again', slotForPick(17, TEAMS) === 1);

// The round boundary is where this math usually breaks.
const drafting = { status: 'drafting', settings: { teams: TEAMS, rounds: ROUNDS } };
const atEndOfRound1 = computeDraftState({ draft: drafting, picks: Array(8).fill({}), mySlot: 2 });
check('countdown survives the snake turn', atEndOfRound1.picksUntilMyTurn === 6,
  `got ${atEndOfRound1.picksUntilMyTurn}, expected 6 (picks 9-14 then mine at 15)`);

const preDraft = computeDraftState({
  draft: { status: 'pre_draft', settings: { teams: TEAMS, rounds: ROUNDS } },
  picks: [],
  mySlot: null,
});
check('no draft order means no invented countdown', preDraft.picksUntilMyTurn === null);

const complete = computeDraftState({
  draft: { status: 'complete', settings: { teams: TEAMS, rounds: ROUNDS } },
  picks: Array(136).fill({}),
  mySlot: 2,
});
check('completed draft has no next pick', complete.isComplete && complete.myUpcomingPicks.length === 0);

/* ---------- name normalisation ---------- */

check('folds the characters NFKD will not', normalizeName('Pascal Groß') === 'pascal gross');
check('folds slashed o', normalizeName('Martin Ødegaard') === 'martin odegaard');
check('strips diacritics', normalizeName('Bruno Guimarães') === 'bruno guimaraes');
check('trims leading whitespace', normalizeName(' Savinho') === 'savinho');

/* ---------- rankings ---------- */

const map = JSON.parse(readFileSync(join(ROOT, 'data/player-map.json'), 'utf8')).byRank;
const ranked = parseRankings(readFileSync(join(ROOT, 'data/Top 150 Consensus Ranks.csv'), 'utf8'))
  .map((p) => ({ ...p, playerId: map[p.rank]?.playerId, pos: map[p.rank]?.pos || p.pos }));

check('150 players parsed', ranked.length === 150);
check('all resolve to a Sleeper id', ranked.every((p) => p.playerId),
  `${ranked.filter((p) => !p.playerId).length} unresolved`);
check('sorted by aggregate score', ranked.every((p, i) => i === 0 || ranked[i - 1].agg <= p.agg));
// A 200 is "unranked by this analyst", not a rank — it must never reach the spread.
check('unranked sentinel never treated as a rank',
  Math.max(...ranked.flatMap((p) => p.analystRanks)) <= 150);
check('players unranked by some analysts exist', ranked.some((p) => p.unrankedBy > 0));
check('tiers are contiguous and capped', new Set(ranked.map((p) => p.tier)).size === TIER_COUNT);
check('agreement reads as agreement', varianceOf(ranked[0], 40).level === 'low');

/* ---------- roster need ---------- */

const empty = computeNeeds({ roster: [], rosterPositions: ROSTER_POSITIONS, picksRemaining: 17 });
check('11 starting slots parsed', empty.slots.length === 11);
check('6 bench slots parsed', empty.benchCount === 6);
// GK is excluded here by design — it's deferred to the last pick, tested below.
check('every outfield position is needed when empty',
  empty.needs.filter((n) => n.pos !== 'GK').every((n) => n.score > 0));

// A midfielder must not consume a flex slot while a dedicated M slot sits open.
const threeMids = computeNeeds({
  roster: [{ position: 'M' }, { position: 'M' }, { position: 'M' }],
  rosterPositions: ROSTER_POSITIONS,
  picksRemaining: 14,
});
check('narrowest eligible slot is filled first',
  threeMids.slots.filter((s) => s.slot === 'M' && s.filledBy).length === 3
  && !threeMids.slots.find((s) => s.slot === 'FMD_FLEX').filledBy);

const fullXi = computeNeeds({
  roster: ['GK', 'D', 'D', 'D', 'M', 'M', 'M', 'F', 'F', 'M', 'D'].map((position) => ({ position })),
  rosterPositions: ROSTER_POSITIONS,
  picksRemaining: 6,
});
check('a full XI zeroes every need', fullXi.needs.every((n) => n.score === 0));
check('a full XI leaves no slot open', fullXi.slots.every((s) => s.filledBy));

const urgent = computeNeeds({ roster: [], rosterPositions: ROSTER_POSITIONS, picksRemaining: 12 });
check('need rises as picks run short',
  urgent.needs.find((n) => n.pos === 'D').score > empty.needs.find((n) => n.pos === 'D').score);

/* ---------- recommendation engine ---------- */

const risk = (i) => survivalRisk(i, 7).risk;
check('inside the window is high risk', risk(0) === 'high' && risk(6) === 'high');
check('just outside is medium', risk(7) === 'medium' && risk(13) === 'medium');
check('well clear is low', risk(14) === 'low');
check('no countdown gives no risk', survivalRisk(0, null).risk === 'low');

const needScores = { GK: 0, D: 2, M: 1, F: 1 };
const plain = recommend({ available: ranked, needScores, picksUntilMyTurn: 7 });
check('at-risk list matches the pick window', plain.atRisk.length === 7);
check('every position gets a best pick', ['D', 'M', 'F'].every((p) => plain.bestByPosition[p]));
// Value must beat positional preference on an empty board — otherwise the engine
// recommends a tier-2 defender over the consensus number one at pick 1.
const openingNeeds = { GK: 0, D: 4.381, M: 4.952, F: 2.095 };
const opening = recommend({ available: ranked, needScores: openingNeeds, picksUntilMyTurn: 7 });
check('the best player in the draft leads at pick 1', opening.bestOverall.player.rank === 1);
check('elite talent at a lesser-need position stays near the top',
  opening.shortlist.slice(0, 6).some((c) => c.player.rank === 2));

check('a full board depletes nothing', depletedPositions(ranked, { D: 1, M: 1, F: 1 }).length === 0);
const noForwards = ranked.filter((p) => p.pos !== 'F');
check('a run on one position is detected',
  depletedPositions(noForwards, { F: 2, M: 1 }).join() === 'F');

/* ---------- market model ---------- */

check('slot map comes from the picks themselves',
  slotToRoster([{ draft_slot: 3, roster_id: 7 }], null).get(3) === 7);
check('a placeholder slot map is ignored pre-draft',
  slotToRoster([], { slot_to_roster_id: { 1: 1 }, draft_order: null }).size === 0);

const runPicks = [...Array(8)].map(() => ({ position: 'D' }));
check('a run shows up in the rates', positionRunRates(runPicks, 8).rates.D === 1);
check('run rates report their sample size', positionRunRates(runPicks, 8).sampleSize === 8);

const sixPicks = { live: true, upcoming: Array(6).fill({ demand: { D: 0.41, M: 0.3, F: 0.2, GK: 0.09 } }) };
const topD = survivalProbability({ player: { pos: 'D' }, rankWithinPosition: 0, market: sixPicks });
const secondD = survivalProbability({ player: { pos: 'D' }, rankWithinPosition: 1, market: sixPicks });
check('the best player at a position is likeliest to go', topD < secondD);
check('survival stays a probability', topD > 0 && topD < 1);
// Weights within a position must be a distribution: without the (1-d) factor they sum
// to 1.8 and the top defender reads as 4% to survive six picks instead of ~22%.
check('within-position weights are normalised', topD > 0.15 && topD < 0.3, `got ${topD.toFixed(3)}`);
check('more picks ahead means less chance of surviving',
  survivalProbability({ player: { pos: 'D' }, rankWithinPosition: 0, market: { live: true, upcoming: sixPicks.upcoming.slice(0, 2) } }) > topD);
check('no market means no survival guess',
  survivalProbability({ player: { pos: 'D' }, rankWithinPosition: 0, market: { live: false } }) === 1);

/* ---------- marks ---------- */

const starMark = new Map([[ranked[8].playerId, 'star']]);
const flagMark = new Map([[ranked[8].playerId, 'flag']]);
const rankOf = (result, playerId) => result.shortlist.findIndex((c) => c.player.playerId === playerId);

const neutral = recommend({ available: ranked, needScores, picksUntilMyTurn: 7 });
const starred = recommend({ available: ranked, needScores, picksUntilMyTurn: 7, marks: starMark });
const flagged = recommend({ available: ranked, needScores, picksUntilMyTurn: 7, marks: flagMark });

check('starring promotes', rankOf(starred, ranked[8].playerId) <= rankOf(neutral, ranked[8].playerId));
check('flagging demotes', rankOf(flagged, ranked[8].playerId) > rankOf(neutral, ranked[8].playerId));
// Flag is now a soft penalty, not an exclusion — 🚫 is the hard one.
check('flagging does not remove the player', rankOf(flagged, ranked[8].playerId) >= 0);

/* ---------- must draft: at most one round early ---------- */

const mustPlayer = ranked.find((p) => expectedRound(p, TEAMS) === 6);
check('expected round follows consensus rank', expectedRound({ rank: 41 }, 8) === 6);

const tooEarly = mustDraftWindow({
  player: mustPlayer, teams: TEAMS, currentRound: 4, betterTierCount: 99, picksUntilMyTurn: 6,
});
const oneEarly = mustDraftWindow({
  player: mustPlayer, teams: TEAMS, currentRound: 5, betterTierCount: 99, picksUntilMyTurn: 6,
});
check('must-draft stays shut two rounds early', tooEarly.open === false);
check('must-draft opens one round early', oneEarly.open === true);
check('a shut window explains itself', /expected R6/.test(tooEarly.reason));
// The second route in: the tier above is effectively gone by my next turn.
check('must-draft opens at a tier boundary', mustDraftWindow({
  player: mustPlayer, teams: TEAMS, currentRound: 1, betterTierCount: 3, picksUntilMyTurn: 6,
}).open === true);

const mustResult = recommend({
  available: ranked,
  needScores,
  picksUntilMyTurn: 6,
  marks: new Map([[mustPlayer.playerId, 'must']]),
  teams: TEAMS,
  currentRound: 6,
});
check('an open must-draft is pinned', mustResult.mustDraft.length === 1);
check('an open must-draft leads the recommendation',
  mustResult.bestOverall.player.playerId === mustPlayer.playerId);
check('a shut must-draft is not pinned', recommend({
  available: ranked, needScores, picksUntilMyTurn: 6, teams: TEAMS, currentRound: 1,
  marks: new Map([[ranked.find((p) => expectedRound(p, TEAMS) === 10).playerId, 'must']]),
}).mustDraft.length === 0);

/* ---------- do not draft: 2 tiers or 2 rounds ---------- */

const tier4 = ranked.find((p) => p.tier === 4);
check('one tier of separation is not enough', neverDraftEscape({
  player: tier4, teams: TEAMS, currentRound: 1, nextBestTier: tier4.tier + 1,
}).escaped === false);
check('two tiers of separation lets them back in', neverDraftEscape({
  player: tier4, teams: TEAMS, currentRound: 1, nextBestTier: tier4.tier + 2,
}).escaped === true);

const due = expectedRound(tier4, TEAMS);
check('one round past expected is not enough', neverDraftEscape({
  player: tier4, teams: TEAMS, currentRound: due + 1, nextBestTier: tier4.tier,
}).escaped === false);
check('two rounds past expected lets them back in', neverDraftEscape({
  player: tier4, teams: TEAMS, currentRound: due + 2, nextBestTier: tier4.tier,
}).escaped === true);

// Regression: "the next player" must mean the best available *other than this one*.
// Comparing against available[0] makes the tier-gap rule unreachable, because that is
// this player whenever they top the board and is at least as good otherwise — the rule
// silently never fired.
const tierGapPool = [ranked.find((p) => p.tier === 1), ...ranked.filter((p) => p.tier >= 3)];
const tierGapResult = recommend({
  available: tierGapPool,
  needScores,
  picksUntilMyTurn: 6,
  marks: new Map([[tierGapPool[0].playerId, 'never']]),
  teams: TEAMS,
  currentRound: 1,
});
check('the 2-tier escape can actually fire',
  tierGapResult.shortlist.some((c) => c.player.playerId === tierGapPool[0].playerId));

const neverMark = new Map([[ranked[3].playerId, 'never']]);
const excludedResult = recommend({
  available: ranked, needScores, picksUntilMyTurn: 6, marks: neverMark, teams: TEAMS, currentRound: 1,
});
check('do-not-draft is excluded outright',
  rankOf(excludedResult, ranked[3].playerId) === -1);
check('exclusions are reported, not silently dropped',
  excludedResult.excluded.some((e) => e.player.playerId === ranked[3].playerId));

const lateResult = recommend({
  available: ranked,
  needScores,
  picksUntilMyTurn: 6,
  marks: neverMark,
  teams: TEAMS,
  currentRound: expectedRound(ranked[3], TEAMS) + 2,
});
check('a do-not-draft that slides far enough reappears',
  rankOf(lateResult, ranked[3].playerId) >= 0);
check('and says why it reappeared', lateResult.shortlist
  .find((c) => c.player.playerId === ranked[3].playerId)
  .reasons.some((r) => /normally excluded/.test(r)));

/* ---------- goalkeeper deferred to the last pick ---------- */

const gkEarly = computeNeeds({ roster: [], rosterPositions: ROSTER_POSITIONS, picksRemaining: 10 });
check('GK need is held at zero while picks remain',
  gkEarly.needs.find((n) => n.pos === 'GK').score === 0);
check('the GK slot is still shown as deferred', gkEarly.gkDeferred === true);
check('deferring GK does not touch other positions',
  gkEarly.needs.find((n) => n.pos === 'D').score > 0);

const gkLast = computeNeeds({ roster: [], rosterPositions: ROSTER_POSITIONS, picksRemaining: 1 });
check('GK need returns on the last pick', gkLast.needs.find((n) => n.pos === 'GK').score > 0);
check('the last pick is forced when no keeper is rostered', gkLast.goalkeeperForced === true);

const gkDone = computeNeeds({
  roster: [{ position: 'GK' }], rosterPositions: ROSTER_POSITIONS, picksRemaining: 1,
});
check('the last pick is free once a keeper is rostered', gkDone.goalkeeperForced === false);
check('a rostered keeper is recognised', gkDone.goalkeeperFilled === true);

// Finishing without a keeper spills players onto the bench past its capacity. Free
// slots must never read as negative — the real signal is that the roster is illegal.
const noKeeper = computeNeeds({
  roster: Array(17).fill(0).map((_, i) => ({ position: ['D', 'M', 'F'][i % 3] })),
  rosterPositions: ROSTER_POSITIONS,
  picksRemaining: 0,
});
check('bench free slots never go negative', noKeeper.benchRemaining >= 0);
check('bench overflow is reported instead', noKeeper.benchOverflow > 0);

const keepers = [
  { playerId: 'g1', name: 'Onana', team: 'MUN', pos: 'GK', unranked: true },
  { playerId: 'g2', name: 'Pickford', team: 'EVE', pos: 'GK', unranked: true },
];
const forced = forceGoalkeeperPick(
  recommend({ available: ranked, needScores, picksUntilMyTurn: 0 }), keepers,
);
check('the forced last pick shows only keepers',
  forced.shortlist.length === 2 && forced.shortlist.every((c) => c.player.pos === 'GK'));
check('the forced last pick leads with a keeper', forced.bestOverall.player.name === 'Onana');
check('nothing is pinned on a forced pick', forced.mustDraft.length === 0);
check('the forced pick is flagged for the UI', forced.forcedGoalkeeper === true);

/* ---------- report ---------- */

if (failures.length) {
  console.error(`${passed} passed, ${failures.length} FAILED\n`);
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}
console.log(`${passed} checks passed`);
