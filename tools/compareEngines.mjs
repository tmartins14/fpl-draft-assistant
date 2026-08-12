#!/usr/bin/env node
/**
 * Does v2 actually decide anything differently from v1?
 *
 * v1 was "best available, nudged by need" — value ordered by rank. v2 adds opportunity
 * cost against an opponent-aware survival model. If the two agree everywhere then the
 * new machinery is decoration, and the interesting place to check is inside tiers 5 and
 * 7, which hold 58 of the 150 players and where consensus rank is nearly flat.
 *
 *   node tools/compareEngines.mjs
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { NEED_WEIGHT } from '../js/config.js';
import { buildMarket } from '../js/market.js';
import { parseRankings } from '../js/rankings.js';
import { computeNeeds, needScoreByPosition } from '../js/roster.js';
import { recommend } from '../js/recommend.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEAMS = 8;
const ROUNDS = 17;
const MY_SLOT = 2;
const ROSTER_POSITIONS = ['F', 'M', 'M', 'M', 'D', 'D', 'D', 'GK',
  'FM_FLEX', 'MD_FLEX', 'FMD_FLEX', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN'];

/** v1: rank-normalised value, need multiplier, no market. */
function recommendV1(available, needScores) {
  const poolSize = Math.max(available.length, 1);
  return [...available]
    .map((player) => ({
      player,
      value: ((poolSize - Math.min(player.rank, poolSize)) / poolSize)
        * (1 + NEED_WEIGHT * (needScores[player.pos] ?? 0)),
    }))
    .sort((a, b) => b.value - a.value);
}

function slotForPick(pickNo) {
  const inRound = (pickNo - 1) % TEAMS;
  return Math.ceil(pickNo / TEAMS) % 2 === 1 ? inRound + 1 : TEAMS - inRound;
}

function makeRandom(seed) {
  let v = seed >>> 0 || 1;
  return () => {
    v ^= v << 13; v >>>= 0; v ^= v >> 17; v ^= v << 5; v >>>= 0;
    return v / 4294967296;
  };
}

const map = JSON.parse(readFileSync(join(ROOT, 'data/player-map.json'), 'utf8')).byRank;
const ranked = parseRankings(readFileSync(join(ROOT, 'data/Top 150 Consensus Ranks.csv'), 'utf8'))
  .map((p) => ({ ...p, playerId: map[p.rank]?.playerId, pos: map[p.rank]?.pos || p.pos }));

const random = makeRandom(11);
// Give each bot a positional lean so runs actually happen — a draft where everyone takes
// best-available has no market to model.
const bias = ['D', 'M', 'F', 'M', 'D', 'F', 'M', 'D'];

const taken = new Set();
const picks = [];
const byRosterId = new Map();
let agreements = 0;
let disagreements = 0;
const flatTierDisagreements = [];

for (let pickNo = 1; pickNo <= TEAMS * ROUNDS; pickNo += 1) {
  const slot = slotForPick(pickNo);
  let myPick = null;
  const available = ranked.filter((p) => p.playerId && !taken.has(p.playerId));
  if (available.length === 0) break;

  if (slot === MY_SLOT) {
    const myRoster = (byRosterId.get(MY_SLOT) ?? []).map((p) => ({ position: p.position }));
    const needs = computeNeeds({
      roster: myRoster,
      rosterPositions: ROSTER_POSITIONS,
      picksRemaining: ROUNDS - myRoster.length,
    });
    const needScores = needScoreByPosition(needs.needs);

    const myUpcoming = [];
    for (let n = pickNo; n <= TEAMS * ROUNDS; n += 1) if (slotForPick(n) === MY_SLOT) myUpcoming.push(n);

    const draftState = {
      teams: TEAMS,
      currentPickNo: pickNo,
      myUpcomingPicks: myUpcoming.slice(1),
      picksUntilMyTurn: 0,
      mySlot: MY_SLOT,
      currentRound: Math.ceil(pickNo / TEAMS),
    };
    // Model the window to my *next* pick, which is what drop-off is measured against.
    const market = buildMarket({
      draftState: { ...draftState, currentPickNo: pickNo + 1 },
      picks,
      byRosterId,
      draft: { settings: { teams: TEAMS, rounds: ROUNDS }, draft_order: { me: MY_SLOT } },
      rosterPositions: ROSTER_POSITIONS,
    });

    const v2 = recommend({
      available,
      needScores,
      picksUntilMyTurn: myUpcoming[1] ? myUpcoming[1] - pickNo : null,
      market,
      teams: TEAMS,
      currentRound: draftState.currentRound,
    });
    const v1 = recommendV1(available, needScores);

    const v1Pick = v1[0].player;
    const v2Pick = v2.shortlist[0]?.player;
    if (!v2Pick) break;

    myPick = v2Pick;

    if (v1Pick.playerId === v2Pick.playerId) agreements += 1;
    else {
      disagreements += 1;
      const row = {
        round: draftState.currentRound,
        v1: `${v1Pick.name} (${v1Pick.pos}, rank ${v1Pick.rank}, T${v1Pick.tier})`,
        v2: `${v2Pick.name} (${v2Pick.pos}, rank ${v2Pick.rank}, T${v2Pick.tier})`,
        why: (v2.shortlist[0].reasons ?? []).join(' · '),
      };
      if ([5, 7].includes(v1Pick.tier) || [5, 7].includes(v2Pick.tier)) flatTierDisagreements.push(row);
      console.log(`R${row.round}  v1: ${row.v1}\n     v2: ${row.v2}\n     ${row.why}\n`);
    }
  }

  // My team follows v2's advice, so the roster — and therefore need — evolves the way it
  // actually would in a draft. Bots take their leaning position most of the time.
  let choice;
  if (slot === MY_SLOT && myPick) {
    choice = myPick;
  } else {
    const wanted = bias[slot - 1];
    const pool = random() < 0.7 ? available.filter((p) => p.pos === wanted) : available;
    choice = (pool.length ? pool : available)[0];
  }
  taken.add(choice.playerId);
  picks.push({
    pick_no: pickNo, draft_slot: slot, roster_id: slot, position: choice.pos, playerId: choice.playerId,
  });
  const list = byRosterId.get(slot) ?? [];
  list.push({ position: choice.pos });
  byRosterId.set(slot, list);
}

console.log('─'.repeat(60));
console.log(`agree ${agreements} · disagree ${disagreements} of ${agreements + disagreements} picks`);
console.log(`disagreements involving the flat tiers 5/7: ${flatTierDisagreements.length}`);
if (disagreements === 0) {
  console.error('\nv2 never differs from v1 — the opportunity-cost model is doing nothing.');
  process.exit(1);
}
