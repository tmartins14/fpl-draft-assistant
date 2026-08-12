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

import { computeDraftState, picksForSlot, slotForPick } from '../js/draftState.js';
import { parseRankings, varianceOf } from '../js/rankings.js';
import { computeNeeds } from '../js/roster.js';
import { depletedPositions, recommend, survivalRisk } from '../js/recommend.js';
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
check('tiers are contiguous and capped', new Set(ranked.map((p) => p.tier)).size === 12);
check('agreement reads as agreement', varianceOf(ranked[0], 40).level === 'low');

/* ---------- roster need ---------- */

const empty = computeNeeds({ roster: [], rosterPositions: ROSTER_POSITIONS, picksRemaining: 17 });
check('11 starting slots parsed', empty.slots.length === 11);
check('6 bench slots parsed', empty.benchCount === 6);
check('every position is needed when empty', empty.needs.every((n) => n.score > 0));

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

const needScores = { GK: 1, D: 2, M: 1, F: 1 };
const plain = recommend({
  available: ranked, needScores, picksUntilMyTurn: 7, starred: new Set(), flagged: new Set(),
});
check('at-risk list matches the pick window', plain.atRisk.length === 7);
check('best overall is the top available', plain.bestOverall.player.rank === ranked[0].rank);
check('every position gets a best pick', ['D', 'M', 'F'].every((p) => plain.bestByPosition[p]));

const marked = recommend({
  available: ranked,
  needScores,
  picksUntilMyTurn: 7,
  starred: new Set([ranked[2].playerId]),
  flagged: new Set([ranked[0].playerId]),
});
check('flagged players leave my shortlist',
  !marked.shortlist.some((c) => c.player.playerId === ranked[0].playerId));
check('flagged players leave best-overall', marked.bestOverall.player.rank !== ranked[0].rank);
// Flagging is my own "avoid" — it must not make anyone else look safer, since rival
// teams will still happily draft that player.
check('flagging does not shift anyone else\'s risk', marked.atRisk[0].index === 1);
check('starred and at-risk surfaces as the actionable signal', marked.dontLetSlip.length === 1);

check('a full board depletes nothing', depletedPositions(ranked, { D: 1, M: 1, F: 1 }).length === 0);
const noForwards = ranked.filter((p) => p.pos !== 'F');
check('a run on one position is detected',
  depletedPositions(noForwards, { F: 2, M: 1 }).join() === 'F');

/* ---------- report ---------- */

if (failures.length) {
  console.error(`${passed} passed, ${failures.length} FAILED\n`);
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}
console.log(`${passed} checks passed`);
