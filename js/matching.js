/**
 * Resolving consensus-CSV rows to Sleeper player_ids.
 *
 * This runs at build time (tools/buildPlayerMap.mjs) against a static CSV and a static
 * player snapshot, so the draft never depends on fuzzy matching succeeding. The same
 * functions are importable at runtime as a fallback for picks whose player_id predates
 * the cached snapshot.
 *
 * @typedef {Object} SleeperPlayer
 * @property {string} player_id
 * @property {string} full_name
 * @property {string} last_name
 * @property {string} team_abbr
 * @property {string} position
 *
 * @typedef {Object} MatchResult
 * @property {string|null} playerId
 * @property {string} method   How it resolved: exact | alias | contains | last_name | unresolved
 * @property {SleeperPlayer[]} [candidates]  Populated when ambiguous.
 */

import { CHAR_FOLD, NAME_ALIASES, TEAM_ALIASES } from './config.js';

const FOLD_PATTERN = new RegExp(`[${Object.keys(CHAR_FOLD).join('')}]`, 'gi');

/**
 * Lowercase, fold the characters NFKD won't decompose, strip diacritics and
 * punctuation, collapse whitespace.
 * @param {string} value
 * @returns {string}
 */
export function normalizeName(value) {
  if (!value) return '';
  const folded = value
    .toLowerCase()
    .replace(FOLD_PATTERN, (ch) => CHAR_FOLD[ch] ?? ch);
  return folded
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalised name with spaces removed — the form used as a lookup key. */
export function nameKey(value) {
  return normalizeName(value).replace(/ /g, '');
}

/** CSV abbreviations map onto Sleeper's; anything unlisted passes through. */
export function canonicalTeam(abbr) {
  if (!abbr) return '';
  const upper = abbr.toUpperCase();
  return TEAM_ALIASES[upper] ?? upper;
}

/**
 * Build lookup indexes over a Sleeper player dictionary.
 * @param {Record<string, SleeperPlayer>} players
 */
export function buildIndex(players) {
  const byFullName = new Map();
  const byLastName = new Map();

  for (const player of Object.values(players)) {
    if (!player || !player.player_id) continue;
    // Some full_name values carry leading whitespace (" Savinho").
    const full = nameKey((player.full_name || '').trim());
    const last = nameKey(player.last_name || '');
    if (full) push(byFullName, full, player);
    if (last) push(byLastName, last, player);
  }
  return { byFullName, byLastName, players };
}

function push(map, key, value) {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

/**
 * Resolve one CSV row to a Sleeper player.
 * @param {{name: string, team: string, pos: string}} row
 * @param {ReturnType<typeof buildIndex>} index
 * @returns {MatchResult}
 */
export function resolvePlayer(row, index) {
  const key = nameKey(row.name);
  const aliased = NAME_ALIASES[key];

  const attempts = [
    { method: 'exact', candidates: index.byFullName.get(key) },
    { method: 'alias', candidates: aliased ? index.byFullName.get(aliased) : undefined },
    { method: 'last_name', candidates: index.byLastName.get(nameKey(lastToken(row.name))) },
    { method: 'contains', candidates: containsMatches(key, index) },
  ];

  for (const attempt of attempts) {
    const candidates = attempt.candidates;
    if (!candidates || candidates.length === 0) continue;
    if (candidates.length === 1) {
      return { playerId: candidates[0].player_id, method: attempt.method };
    }
    const narrowed = narrow(candidates, row);
    if (narrowed.length === 1) {
      return { playerId: narrowed[0].player_id, method: `${attempt.method}+tiebreak` };
    }
    return { playerId: null, method: 'ambiguous', candidates: narrowed.length ? narrowed : candidates };
  }

  return { playerId: null, method: 'unresolved' };
}

/** Team first, then position. Team is only ever a tiebreaker — abbreviations and transfers both drift. */
function narrow(candidates, row) {
  const byTeam = candidates.filter((c) => canonicalTeam(c.team_abbr) === canonicalTeam(row.team));
  if (byTeam.length === 1) return byTeam;
  const pool = byTeam.length ? byTeam : candidates;
  const byPosition = pool.filter((c) => (c.position || '') === row.pos);
  return byPosition.length ? byPosition : pool;
}

function lastToken(name) {
  const parts = normalizeName(name).split(' ');
  return parts[parts.length - 1] || '';
}

function containsMatches(key, index) {
  if (!key || key.length < 4) return [];
  const hits = [];
  for (const [fullKey, players] of index.byFullName) {
    if (fullKey.includes(key)) hits.push(...players);
  }
  return hits;
}
