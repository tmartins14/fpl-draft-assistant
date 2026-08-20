/**
 * Pure logic over data/targets.json (build_targets.py's output) — no DOM, no fetch.
 *
 * targets.json's canonical player names come from the consensus CSV; the board displays
 * Sleeper's name, which disagrees with the CSV on ~1 in 6 players (mostly accents, a couple
 * not fold-equivalent at all — "Danny Ballard"/"Dan Ballard"). data/player-map.json already
 * carries both spellings per rank, so joining through its csvName field needs no fuzzy
 * matching: same source string on both sides.
 */

import { nameKey } from './matching.js';

const TINT_ORDER = ['positive', 'negative', 'neutral'];

/**
 * @param {Object|null} targets   Parsed targets.json, or null if it wasn't found.
 * @param {Object|null} mapJson   Parsed data/player-map.json.
 * @returns {{byPlayerId: Map<string, Object>, unresolved: string[]}}
 */
export function joinTargetsToPlayerIds(targets, mapJson) {
  const byPlayerId = new Map();
  const unresolved = [];
  if (!targets || !mapJson) return { byPlayerId, unresolved };

  const playerIdByCsvName = new Map();
  for (const entry of Object.values(mapJson.byRank ?? {})) {
    if (entry.csvName && entry.playerId) playerIdByCsvName.set(nameKey(entry.csvName), entry.playerId);
  }

  for (const [canonicalName, data] of Object.entries(targets.players ?? {})) {
    const playerId = playerIdByCsvName.get(nameKey(canonicalName));
    if (!playerId) {
      unresolved.push(canonicalName);
      continue;
    }
    byPlayerId.set(playerId, { ...data, canonicalName });
  }

  return { byPlayerId, unresolved };
}

/**
 * Reverse of joinTargetsToPlayerIds's map — canonical (CSV) name -> playerId. Used to resolve
 * an Articles-page chip (which carries the CSV name) to a board row.
 * @param {Map<string, Object>} byPlayerId
 * @returns {Map<string, string>}
 */
export function playerIdByCanonicalName(byPlayerId) {
  const map = new Map();
  for (const [playerId, entry] of byPlayerId) map.set(entry.canonicalName, playerId);
  return map;
}

/** @returns {Map<string, Object>} article id -> article */
export function articlesById(targets) {
  const map = new Map();
  for (const article of targets?.articles ?? []) map.set(article.id, article);
  return map;
}

/** Articles grouped for display: tint (positive, negative, neutral) then title. */
export function sortedArticles(targets) {
  return [...(targets?.articles ?? [])].sort((a, b) => {
    const tintDiff = TINT_ORDER.indexOf(a.tint) - TINT_ORDER.indexOf(b.tint);
    return tintDiff !== 0 ? tintDiff : a.title.localeCompare(b.title);
  });
}

/**
 * 75th percentile of analyst spread among mentioned players with a known spread — the
 * threshold for the "high disagreement" board filter. Computed from whatever targets.json
 * actually contains, not a fixed number, so it stays meaningful as articles are added.
 * @param {Map<string, Object>} byPlayerId
 * @param {number} percentile
 * @returns {number|null}
 */
export function highDisagreementThreshold(byPlayerId, percentile) {
  const spreads = [...byPlayerId.values()]
    .map((entry) => entry.spread)
    .filter((s) => s != null)
    .sort((a, b) => a - b);
  if (!spreads.length) return null;
  const index = Math.min(spreads.length - 1, Math.floor(percentile * spreads.length));
  return spreads[index];
}
