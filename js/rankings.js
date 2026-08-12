/**
 * Parsing the Top 150 consensus CSV into a ranked player pool.
 *
 * Shape notes, all confirmed against the file: UTF-8 BOM; 14 columns; the first column
 * packs rank and name together ("1: Bruno Fernandes"); no commas inside names; nine
 * analyst columns; no empty cells.
 *
 * @typedef {Object} RankedPlayer
 * @property {number} rank         Consensus rank, 1-150.
 * @property {string} name         As written in the CSV (already ASCII-folded).
 * @property {string} team         CSV abbreviation — may disagree with Sleeper's.
 * @property {string} pos          D | M | F.
 * @property {number} agg          Aggregate score; the primary sort key.
 * @property {number} movement     The CSV's +/- column.
 * @property {number[]} analystRanks  Real ranks only, sentinels dropped.
 * @property {number} unrankedBy   How many of the nine analysts left them unranked.
 * @property {number|null} spread  max-min over real ranks, or null if under two exist.
 * @property {number} tier         1-based tier index.
 */

import { ANALYST_COLUMNS, TIER_COUNT, UNRANKED_SENTINEL } from './config.js';

/**
 * @param {string} text  Raw CSV text.
 * @returns {RankedPlayer[]}
 */
export function parseRankings(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  const players = lines.slice(1).map(parseRow).filter(Boolean);
  return assignTiers(players);
}

/** @returns {RankedPlayer|null} */
function parseRow(line) {
  const cells = line.split(',');
  if (cells.length < 13) return null;

  const [rankAndName, team, pos, ...rest] = cells;
  const separator = rankAndName.indexOf(':');
  const rank = Number(rankAndName.slice(0, separator).trim());
  const name = rankAndName.slice(separator + 1).trim();

  const analystCells = rest.slice(0, ANALYST_COLUMNS.length).map(Number);
  const agg = Number(rest[ANALYST_COLUMNS.length]);
  const movement = Number(rest[ANALYST_COLUMNS.length + 1]);

  // A 200 means "this analyst didn't rank them", not "they're the 200th best player".
  const analystRanks = analystCells.filter((v) => Number.isFinite(v) && v !== UNRANKED_SENTINEL);
  const unrankedBy = analystCells.length - analystRanks.length;

  return {
    rank,
    name,
    team: team.trim(),
    pos: pos.trim(),
    agg,
    movement: Number.isFinite(movement) ? movement : 0,
    analystRanks,
    unrankedBy,
    spread: analystRanks.length >= 2 ? Math.max(...analystRanks) - Math.min(...analystRanks) : null,
    tier: 1,
  };
}

/**
 * Tier boundaries fall at the TIER_COUNT-1 largest gaps in Agg. between neighbours.
 * @param {RankedPlayer[]} players
 * @returns {RankedPlayer[]}
 */
export function assignTiers(players) {
  const sorted = [...players].sort((a, b) => a.agg - b.agg);
  const gaps = sorted.slice(1).map((p, i) => ({ index: i + 1, size: p.agg - sorted[i].agg }));

  const boundaries = new Set(
    [...gaps]
      .sort((a, b) => b.size - a.size)
      .slice(0, Math.max(0, TIER_COUNT - 1))
      .map((g) => g.index),
  );

  let tier = 1;
  sorted.forEach((player, i) => {
    if (boundaries.has(i)) tier += 1;
    player.tier = tier;
  });
  return sorted;
}

/**
 * Wide analyst disagreement means the consensus rank is a weaker predictor of when
 * they'll actually go. Surfaced as a qualifier on risk, never folded into the rank.
 * @param {RankedPlayer} player
 * @param {number} highVarianceSpread
 * @returns {{level: 'high'|'low'|'unknown', label: string}}
 */
export function varianceOf(player, highVarianceSpread) {
  if (player.spread === null) {
    return { level: 'unknown', label: 'barely ranked' };
  }
  if (player.unrankedBy >= 5) {
    return { level: 'high', label: `only ${9 - player.unrankedBy} analysts ranked them` };
  }
  if (player.spread >= highVarianceSpread) {
    return { level: 'high', label: `high variance (${player.spread} spread)` };
  }
  return { level: 'low', label: 'analysts agree' };
}
