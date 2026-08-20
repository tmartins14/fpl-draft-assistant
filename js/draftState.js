/**
 * Deriving live draft state from the pick feed.
 *
 * The API's pick list is ground truth for what has already happened. Forward
 * projection (whose turn, when I pick next) is computed, because there's nothing to
 * read it from until it happens.
 *
 * @typedef {Object} DraftState
 * @property {string} status            pre_draft | drafting | complete
 * @property {number} teams
 * @property {number} rounds
 * @property {number} totalPicks
 * @property {number} currentPickNo     1-based; totalPicks+1 when finished.
 * @property {number} currentRound
 * @property {number|null} currentSlot
 * @property {number|null} mySlot       null until the draft order is published.
 * @property {number[]} myUpcomingPicks Absolute pick numbers still to come.
 * @property {number|null} picksUntilMyTurn  0 when it's my pick, null if slot unknown.
 * @property {boolean} isMyTurn
 */

/**
 * Which draft slot owns a given pick number in a snake draft.
 * Odd rounds run 1..teams, even rounds run teams..1.
 * @param {number} pickNo 1-based
 * @param {number} teams
 * @returns {number}
 */
export function slotForPick(pickNo, teams) {
  const indexInRound = (pickNo - 1) % teams;
  const round = Math.ceil(pickNo / teams);
  return round % 2 === 1 ? indexInRound + 1 : teams - indexInRound;
}

/**
 * Every pick number belonging to a slot, in order.
 * @returns {number[]}
 */
export function picksForSlot(slot, teams, rounds) {
  const picks = [];
  for (let round = 1; round <= rounds; round += 1) {
    const offset = round % 2 === 1 ? slot : teams - slot + 1;
    picks.push((round - 1) * teams + offset);
  }
  return picks;
}

/**
 * Resolve my draft slot. `draft_order` maps user_id -> slot, but it's null until the
 * commissioner sets the order, so this can legitimately return null pre-draft.
 * @param {any} draft
 * @param {string} userId
 * @param {number|null} rosterId
 * @returns {number|null}
 */
export function findMySlot(draft, userId, rosterId) {
  const order = draft?.draft_order;
  if (order && userId && order[userId] != null) return Number(order[userId]);

  // Fall back to slot_to_roster_id, but only once the draft order actually exists —
  // pre-draft it's a placeholder identity map that would give a confidently wrong slot.
  const slotToRoster = draft?.slot_to_roster_id;
  if (order && slotToRoster && rosterId != null) {
    for (const [slot, roster] of Object.entries(slotToRoster)) {
      if (Number(roster) === Number(rosterId)) return Number(slot);
    }
  }
  return null;
}

/**
 * @param {{draft: any, picks: any[], mySlot: number|null}} input
 * @returns {DraftState}
 */
export function computeDraftState({ draft, picks, mySlot }) {
  const teams = Number(draft?.settings?.teams) || 8;
  const rounds = Number(draft?.settings?.rounds) || 0;
  const totalPicks = teams * rounds;
  const made = picks.length;

  const isComplete = draft?.status === 'complete' || (totalPicks > 0 && made >= totalPicks);
  const currentPickNo = Math.min(made + 1, totalPicks || made + 1);
  const currentRound = Math.ceil(currentPickNo / teams);

  const upcoming = mySlot
    ? picksForSlot(mySlot, teams, rounds).filter((p) => p > made)
    : [];

  return {
    status: draft?.status ?? 'unknown',
    teams,
    rounds,
    totalPicks,
    currentPickNo,
    currentRound,
    currentSlot: isComplete ? null : slotForPick(currentPickNo, teams),
    mySlot,
    myUpcomingPicks: upcoming,
    picksUntilMyTurn: upcoming.length ? upcoming[0] - currentPickNo : null,
    isMyTurn: upcoming.length > 0 && upcoming[0] === currentPickNo,
    isComplete,
  };
}

/**
 * How many picks other teams make between my next pick and the one after — the window
 * a player has to survive if I pass on them now.
 * @param {DraftState} state
 * @returns {number|null}
 */
export function gapAfterNextPick(state) {
  const [next, following] = state.myUpcomingPicks;
  if (next == null || following == null) return null;
  return following - next - 1;
}

/**
 * Map picks onto rosters and resolved players.
 * @param {{picks: any[], playersById: Record<string, any>, rankedByPlayerId: Map<string, any>}} input
 */
export function indexPicks({ picks, playersById, rankedByPlayerId }) {
  const draftedPlayerIds = new Set();
  const byRosterId = new Map();
  const unresolved = [];

  for (const pick of picks) {
    const playerId = String(pick.player_id ?? '');
    draftedPlayerIds.add(playerId);

    const sleeperPlayer = playersById[playerId];
    const ranked = rankedByPlayerId.get(playerId) ?? null;

    // metadata is the fallback when a pick names a player added after our snapshot.
    const name = (sleeperPlayer?.full_name || '').trim()
      || [pick.metadata?.first_name, pick.metadata?.last_name].filter(Boolean).join(' ').trim();
    const position = sleeperPlayer?.position || pick.metadata?.position || '';
    // Dual-eligible players (e.g. Szoboszlai is D/M) can legally fill either slot —
    // Sleeper's own dictionary is the only source for this, metadata never carries it.
    const positions = sleeperPlayer?.fantasy_positions?.length
      ? sleeperPlayer.fantasy_positions
      : [position].filter(Boolean);

    if (!name) unresolved.push(pick);

    const entry = {
      pickNo: pick.pick_no,
      round: pick.round,
      rosterId: pick.roster_id,
      playerId,
      name: name || `Unknown player ${playerId}`,
      team: sleeperPlayer?.team_abbr || pick.metadata?.team || '',
      position,
      positions,
      ranked,
    };

    const list = byRosterId.get(pick.roster_id);
    if (list) list.push(entry);
    else byRosterId.set(pick.roster_id, [entry]);
  }

  return { draftedPlayerIds, byRosterId, unresolved };
}
