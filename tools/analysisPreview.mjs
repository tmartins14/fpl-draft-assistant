#!/usr/bin/env node
/**
 * Prints the post-draft recap (grades, scores, records, every steal/reach candidate)
 * for the real league in local-config.json.
 *
 * This is how the numbers behind content/draft-analysis.json's hand-written prose were
 * read — rerun it after a redraft (or a league reset) to see whether that prose still
 * matches reality.
 *
 *   node tools/analysisPreview.mjs
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { PATHS } from '../js/config.js';
import { getDraft, getDraftPicks, getLeague, getLeagueRosters, getLeagueUsers } from '../js/sleeper.js';
import { indexPicks } from '../js/draftState.js';
import { parseRankings } from '../js/rankings.js';
import { analyzeDraft } from '../js/analysis.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

async function readJson(relativePath) {
  return JSON.parse(await readFile(join(ROOT, relativePath), 'utf8'));
}

async function main() {
  const localConfig = await readJson('local-config.json');
  const map = (await readJson(PATHS.playerMap)).byRank;
  const playersById = await readJson(PATHS.playersSnapshot);
  const csv = await readFile(join(ROOT, PATHS.rankingsCsv), 'utf8');

  const ranked = parseRankings(csv).map((p) => {
    const entry = map[p.rank];
    return { ...p, playerId: entry?.playerId ?? null, pos: entry?.pos || p.pos };
  });
  const rankedByPlayerId = new Map(ranked.filter((p) => p.playerId).map((p) => [p.playerId, p]));

  const [league, draft, { picks }, users, rosters] = await Promise.all([
    getLeague(localConfig.leagueId),
    getDraft(localConfig.draftId),
    getDraftPicks(localConfig.draftId),
    getLeagueUsers(localConfig.leagueId),
    getLeagueRosters(localConfig.leagueId),
  ]);

  if (draft.status !== 'complete') {
    console.warn(`Warning: draft status is "${draft.status}", not "complete" — numbers will be partial.`);
  }

  const displayNameByUserId = new Map(
    users.map((u) => [u.user_id, u.metadata?.team_name || u.display_name || u.user_id]),
  );
  const teamNameByRosterId = new Map(
    rosters.map((r) => [r.roster_id, r.owner_id ? displayNameByUserId.get(r.owner_id) : `roster ${r.roster_id}`]),
  );

  const { byRosterId, unresolved } = indexPicks({ picks, playersById, rankedByPlayerId });
  if (unresolved.length) {
    console.warn(`${unresolved.length} pick(s) did not resolve to a player.`);
  }

  const { teams, draftSteal, draftReach } = analyzeDraft({
    byRosterId,
    rosterPositions: league.roster_positions ?? [],
  });

  console.log(`\n=== ${league.name} — draft recap ===\n`);
  for (const team of teams) {
    const name = teamNameByRosterId.get(team.rosterId) ?? `roster ${team.rosterId}`;
    console.log(`${team.grade}  ${name} (roster ${team.rosterId}) — score ${team.score}, projected ${team.record.wins}-${team.record.losses}`);
    const pos = Object.entries(team.positionStrength)
      .map(([p, s]) => `${p} #${s.leagueRank} (${s.value})`)
      .join('  ');
    console.log(`     ${pos}`);
    if (team.steal) {
      console.log(`     steal: ${team.steal.name} — rank ${team.steal.rank}, taken pick ${team.steal.pickNo} (round ${team.steal.round}), delta +${team.steal.delta}`);
    }
    if (team.reach) {
      console.log(`     reach: ${team.reach.name} — rank ${team.reach.rank}, taken pick ${team.reach.pickNo} (round ${team.reach.round}), delta ${team.reach.delta}`);
    }
    console.log('');
  }

  console.log('=== Draft-wide ===');
  if (draftSteal) {
    console.log(`Biggest steal: ${draftSteal.name} — rank ${draftSteal.rank}, taken pick ${draftSteal.pickNo} (round ${draftSteal.round}), delta +${draftSteal.delta} — ${teamNameByRosterId.get(draftSteal.rosterId)}`);
  }
  if (draftReach) {
    console.log(`Biggest reach: ${draftReach.name} — rank ${draftReach.rank}, taken pick ${draftReach.pickNo} (round ${draftReach.round}), delta ${draftReach.delta} — ${teamNameByRosterId.get(draftReach.rosterId)}`);
  }

  const totalWins = teams.reduce((sum, t) => sum + t.record.wins, 0);
  console.log(`\nSanity: total projected wins across the league = ${totalWins} (target ~${teams.length * 19})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
