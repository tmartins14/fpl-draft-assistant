/**
 * Offline replay.
 *
 * The real draft is pre_draft with a null draft order, so there is no live pick feed to
 * develop against. This synthesises one: a plausible 136-pick snake draft drawn from
 * the consensus rankings with some reach/slide noise, plus goalkeepers taken from the
 * Sleeper pool (the rankings have none).
 *
 * Enable with ?replay=1, optionally &speed=300 (ms per pick) and &seed=42.
 *
 * Browser-safe by design — app.js imports it directly, so nothing here may touch node
 * built-ins at module scope.
 */

const TEAMS = 8;
const ROUNDS = 17;

/** Deterministic PRNG so a replay can be re-run identically while debugging. */
function makeRandom(seed) {
  let value = seed >>> 0 || 1;
  return () => {
    value ^= value << 13; value >>>= 0;
    value ^= value >> 17;
    value ^= value << 5; value >>>= 0;
    return value / 4294967296;
  };
}

export function isReplayMode() {
  return new URLSearchParams(location.search).get('replay') === '1';
}

function slotForPick(pickNo, teams) {
  const indexInRound = (pickNo - 1) % teams;
  const round = Math.ceil(pickNo / teams);
  return round % 2 === 1 ? indexInRound + 1 : teams - indexInRound;
}

/**
 * Each bot leans toward a position, so positional runs actually happen. A draft where
 * everyone takes best-available has no market to model, which would make the Market
 * panel and the survival numbers untestable offline.
 */
const TEAM_BIAS = ['D', 'M', 'F', 'M', 'D', 'F', 'M', 'D'];

/**
 * Pick order: mostly best-available at the team's preferred position, with some reach,
 * and a keeper late. Enough realism to exercise the need model and the market.
 */
function buildPickStream({ ranked, goalkeepers, random }) {
  const pool = ranked.filter((p) => p.playerId);
  const keepers = [...goalkeepers];
  const takenGk = new Set();
  const picks = [];

  for (let pickNo = 1; pickNo <= TEAMS * ROUNDS; pickNo += 1) {
    const round = Math.ceil(pickNo / TEAMS);
    const slot = slotForPick(pickNo, TEAMS);
    const rosterId = slot;

    let player;
    // Keepers get taken in the back third, one per team.
    if (round >= 12 && !takenGk.has(rosterId) && keepers.length && random() < 0.5) {
      player = keepers.shift();
      takenGk.add(rosterId);
    } else if (pool.length) {
      const wanted = TEAM_BIAS[slot - 1];
      const preferred = random() < 0.65
        ? pool.map((p, i) => (p.pos === wanted ? i : -1)).filter((i) => i >= 0)
        : [];
      // Reach up to 4 spots down rather than always taking the very top name.
      const reach = Math.floor(random() ** 2 * 5);
      const index = preferred.length
        ? preferred[Math.min(reach, preferred.length - 1)]
        : Math.min(reach, pool.length - 1);
      player = pool.splice(index, 1)[0];
    } else if (keepers.length) {
      player = keepers.shift();
    } else {
      break;
    }

    picks.push({
      pick_no: pickNo,
      round,
      draft_slot: slot,
      roster_id: rosterId,
      player_id: player.playerId,
      metadata: {
        first_name: player.name.split(' ')[0],
        last_name: player.name.split(' ').slice(1).join(' '),
        team: player.team,
        position: player.pos,
      },
    });
  }
  return picks;
}

/**
 * Drives the app's state object through a synthetic draft.
 * @param {Object} state  The app's mutable state.
 * @param {Function} render
 * @param {Object} ui
 */
export function startReplay(state, render, ui) {
  const params = new URLSearchParams(location.search);
  const speed = Number(params.get('speed')) || 400;
  const seed = Number(params.get('seed')) || 7;
  const random = makeRandom(seed);

  const goalkeepers = Object.values(state.players)
    .filter((p) => p && p.position === 'GK' && p.team_abbr && p.active !== false)
    .slice(0, 20)
    .map((p) => ({ playerId: String(p.player_id), name: (p.full_name || '').trim(), team: p.team_abbr, pos: 'GK' }));

  const stream = buildPickStream({ ranked: state.ranked, goalkeepers, random });

  // Stand in for everything connect() would normally have fetched.
  state.league = {
    name: 'REPLAY — synthetic draft',
    sport: 'clubsoccer:epl',
    roster_positions: ['F', 'M', 'M', 'M', 'D', 'D', 'D', 'GK', 'FM_FLEX', 'MD_FLEX', 'FMD_FLEX',
      'BN', 'BN', 'BN', 'BN', 'BN', 'BN'],
  };
  state.draft = {
    status: 'drafting',
    settings: { teams: TEAMS, rounds: ROUNDS },
    draft_order: Object.fromEntries(Array.from({ length: TEAMS }, (_, i) => [`user${i + 1}`, i + 1])),
    slot_to_roster_id: Object.fromEntries(Array.from({ length: TEAMS }, (_, i) => [i + 1, i + 1])),
  };
  state.myRosterId = 2;
  state.mySlot = 2;
  state.userId = 'user2';
  state.teamNameByRosterId = new Map(
    Array.from({ length: TEAMS }, (_, i) => [i + 1, i + 1 === 2 ? 'You (replay)' : `Bot ${i + 1}`]),
  );
  state.teamNameBySlot = new Map(
    Array.from({ length: TEAMS }, (_, i) => [i + 1, i + 1 === 2 ? 'You (replay)' : `Bot ${i + 1}`]),
  );
  state.picks = [];

  ui.renderLeagueName('REPLAY — synthetic draft (not live)');

  let index = 0;
  const step = () => {
    if (index >= stream.length) {
      state.draft.status = 'complete';
      render();
      ui.renderSync({ status: 'idle', text: `replay finished — ${stream.length} picks` });
      return;
    }
    state.picks = stream.slice(0, index + 1);
    index += 1;
    render();
    ui.renderSync({ status: 'live', text: `replay pick ${index}/${stream.length}` });
    setTimeout(step, speed);
  };

  step();
}
