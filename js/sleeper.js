/**
 * Sleeper read-only API client.
 *
 * No auth needed for public GETs, and CORS is open (`access-control-allow-origin: *`),
 * so this runs straight from the browser with no proxy. See SPIKE-FINDINGS.md.
 *
 * @typedef {Object} Pick
 * @property {number} pick_no
 * @property {number} round
 * @property {number} draft_slot
 * @property {number} roster_id
 * @property {string} player_id
 * @property {string} picked_by
 * @property {{first_name?: string, last_name?: string, team?: string, position?: string}} metadata
 */

import { API_BASE } from './config.js';

/** ETags per URL, so polling can ask for a 304 instead of re-downloading picks. */
const etags = new Map();

/**
 * @param {string} path
 * @param {{useEtag?: boolean}} [options]
 * @returns {Promise<{data: any, notModified: boolean}>}
 */
async function get(path, options = {}) {
  const url = `${API_BASE}${path}`;
  const headers = {};
  if (options.useEtag && etags.has(url)) headers['If-None-Match'] = etags.get(url);

  const response = await fetch(url, { headers });

  if (response.status === 304) return { data: null, notModified: true };
  if (!response.ok) throw new Error(`${path} → HTTP ${response.status}`);

  const etag = response.headers.get('etag');
  if (etag) etags.set(url, etag);

  return { data: await response.json(), notModified: false };
}

/** @returns {Promise<any>} */
export async function getLeague(leagueId) {
  const { data } = await get(`/league/${leagueId}`);
  if (!data) throw new Error(`League ${leagueId} not found`);
  return data;
}

export async function getLeagueUsers(leagueId) {
  const { data } = await get(`/league/${leagueId}/users`);
  return data ?? [];
}

export async function getLeagueRosters(leagueId) {
  const { data } = await get(`/league/${leagueId}/rosters`);
  return data ?? [];
}

export async function getLeagueDrafts(leagueId) {
  const { data } = await get(`/league/${leagueId}/drafts`);
  return data ?? [];
}

export async function getDraft(draftId) {
  const { data } = await get(`/draft/${draftId}`);
  if (!data) throw new Error(`Draft ${draftId} not found`);
  return data;
}

/**
 * Poll target. Returns notModified when the ETag matched, so the caller can skip a
 * re-render entirely.
 * @returns {Promise<{picks: Pick[]|null, notModified: boolean}>}
 */
export async function getDraftPicks(draftId) {
  const { data, notModified } = await get(`/draft/${draftId}/picks`, { useEtag: true });
  return { picks: notModified ? null : (data ?? []), notModified };
}

/** @returns {Promise<{user_id: string, display_name: string}|null>} */
export async function getUser(username) {
  const { data } = await get(`/user/${encodeURIComponent(username)}`);
  return data;
}

/**
 * The 1817-player EPL dictionary. Served from the local cache when present — it's
 * 2.2 MB and doesn't change during a draft.
 * @returns {Promise<Record<string, any>>}
 */
export async function getPlayers(snapshotPath, sport) {
  try {
    const response = await fetch(snapshotPath);
    if (response.ok) return await response.json();
  } catch {
    // Cache missing — fall through to the live endpoint.
  }
  const { data } = await get(`/players/${sport}`);
  return data ?? {};
}
