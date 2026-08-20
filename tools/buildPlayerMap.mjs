#!/usr/bin/env node
/**
 * Resolves every row of the consensus CSV to a Sleeper player_id and writes
 * data/player-map.json.
 *
 * Run this whenever the CSV changes. It exits non-zero if any row fails to resolve or
 * resolves ambiguously — silently dropping a player would show them as available all
 * the way through a draft in which they'd already been taken.
 *
 *   node tools/buildPlayerMap.mjs [--offline]
 */

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { API_BASE, PATHS, SPORT } from '../js/config.js';
import { buildIndex, resolvePlayer } from '../js/matching.js';
import { parseRankings } from '../js/rankings.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const offline = process.argv.includes('--offline');

async function loadPlayers() {
  const cachePath = join(ROOT, PATHS.playersSnapshot);
  if (offline) {
    console.log('reading cached snapshot (--offline)');
    return JSON.parse(await readFile(cachePath, 'utf8'));
  }

  const url = `${API_BASE}/players/${SPORT}`;
  console.log(`fetching ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`players fetch failed: ${response.status}`);

  const players = await response.json();
  const count = Object.keys(players).length;
  if (count === 0) throw new Error(`players/${SPORT} returned an empty object`);

  await writeFile(cachePath, JSON.stringify(players));
  console.log(`cached ${count} players → ${PATHS.playersSnapshot}`);
  return players;
}

async function main() {
  const players = await loadPlayers();
  const index = buildIndex(players);
  const csv = await readFile(join(ROOT, PATHS.rankingsCsv), 'utf8');
  const ranked = parseRankings(csv);

  const entries = {};
  const failures = [];
  const methods = {};

  for (const row of ranked) {
    const result = resolvePlayer(row, index);
    methods[result.method] = (methods[result.method] ?? 0) + 1;

    if (!result.playerId) {
      failures.push({ ...row, result });
      continue;
    }
    const player = players[result.playerId];
    entries[row.rank] = {
      playerId: result.playerId,
      csvName: row.name,
      sleeperName: (player.full_name || '').trim(),
      // Sleeper's team is live and the CSV's predates transfers, so Sleeper wins.
      team: player.team_abbr,
      csvTeam: row.team,
      pos: player.position || row.pos,
      // Sleeper allows dual-eligible players (e.g. Szoboszlai is D/M) to fill either
      // slot in a legal roster — enforce_position_limits checks this array, not `pos`.
      // Falls back to the single position when Sleeper doesn't carry the list.
      positions: player.fantasy_positions?.length ? player.fantasy_positions : [player.position || row.pos],
      method: result.method,
    };
  }

  const teamMoves = Object.values(entries).filter((e) => e.team !== e.csvTeam);
  console.log(`\nresolved ${Object.keys(entries).length}/${ranked.length}`);
  console.log('methods:', methods);
  console.log(`team differences (aliases + transfers): ${teamMoves.length}`);

  if (failures.length) {
    console.error(`\nFAILED to resolve ${failures.length}:`);
    for (const f of failures) {
      const cands = (f.result.candidates ?? [])
        .map((c) => `${(c.full_name || '').trim()} (${c.team_abbr} ${c.position})`)
        .join(', ');
      console.error(`  ${f.name} [${f.team} ${f.pos}] — ${f.result.method}${cands ? ` → ${cands}` : ''}`);
    }
    process.exit(1);
  }

  await writeFile(
    join(ROOT, PATHS.playerMap),
    `${JSON.stringify({ sport: SPORT, generatedAt: new Date().toISOString(), byRank: entries }, null, 2)}\n`,
  );
  console.log(`\nwrote ${PATHS.playerMap}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
