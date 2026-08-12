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

/**
 * Last-seen ETag per URL.
 *
 * These can only be compared client-side, not sent back. Sleeper exposes `etag` via
 * `access-control-expose-headers` so it's readable, but `If-None-Match` is not a
 * CORS-safelisted request header, and adding it turns the GET into a preflighted
 * request — Sleeper answers OPTIONS with 204 and *no* `access-control-allow-headers`,
 * so the browser blocks the real request and fetch rejects with "Failed to fetch".
 *
 * Verified directly against /draft/<id>/picks: plain GET 200, same GET with
 * If-None-Match fails. So we pay the bandwidth and just skip the re-render.
 */
const etags = new Map();

/**
 * Forget every cached ETag.
 *
 * Needed on a full refresh: after a league reset the pick list can legitimately return
 * to what it was before, and a matching ETag would be read as "nothing changed".
 */
export function clearEtags() {
  etags.clear();
}

/**
 * @param {string} path
 * @param {{trackEtag?: boolean}} [options]
 * @returns {Promise<{data: any, notModified: boolean}>}
 */
async function get(path, options = {}) {
  const url = `${API_BASE}${path}`;

  let response;
  try {
    response = await fetch(url);
  } catch (error) {
    // fetch rejects with a bare "Failed to fetch" for every network-layer problem —
    // offline, DNS, blocked by an extension, CORS. Say which call died and what to check.
    throw new Error(`Could not reach Sleeper (${path}) — check your connection, VPN, or ad blocker`);
  }

  if (response.status === 404) throw new Error(`${path} → not found (404). Check the ID.`);
  if (response.status === 429) throw new Error(`${path} → rate limited (429). Slow the poll interval.`);
  if (!response.ok) throw new Error(`${path} → HTTP ${response.status}`);

  const data = await response.json();

  if (options.trackEtag) {
    const etag = response.headers.get('etag');
    const unchanged = etag != null && etags.get(url) === etag;
    if (etag) etags.set(url, etag);
    return { data, notModified: unchanged };
  }

  return { data, notModified: false };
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
 * Poll target. `notModified` means the ETag matched the previous response, so the
 * caller can skip re-rendering — the payload was still downloaded (see above).
 * @returns {Promise<{picks: Pick[]|null, notModified: boolean}>}
 */
export async function getDraftPicks(draftId) {
  const { data, notModified } = await get(`/draft/${draftId}/picks`, { trackEtag: true });
  return { picks: data ?? [], notModified };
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
