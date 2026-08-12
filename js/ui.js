/**
 * Rendering. Every function takes state and writes to the DOM; none of them fetch or
 * mutate state, so the poll loop can call render() unconditionally.
 */

const $ = (id) => document.getElementById(id);

const POSITION_ORDER = ['GK', 'D', 'M', 'F'];

/* ---------- top bar ---------- */

export function renderClock(state, teamNameBySlot) {
  $('currentPick').textContent = state
    ? `${state.currentPickNo} / ${state.totalPicks}  (R${state.currentRound})`
    : '—';

  const onClock = $('onTheClock');
  onClock.textContent = !state || state.isComplete
    ? '—'
    : (teamNameBySlot.get(state.currentSlot) ?? `slot ${state.currentSlot ?? '?'}`);

  const until = $('untilMyPick');
  const item = until.closest('.clock-item');
  if (!state || state.picksUntilMyTurn == null) {
    until.textContent = state?.mySlot == null ? 'order TBD' : '—';
    item.classList.remove('my-turn');
  } else if (state.isMyTurn) {
    until.textContent = 'YOU';
    item.classList.add('my-turn');
  } else {
    until.textContent = String(state.picksUntilMyTurn);
    item.classList.remove('my-turn');
  }
}

export function renderSync({ status, text }) {
  const dot = $('syncDot');
  dot.className = `dot ${status}`;
  $('syncText').textContent = text;
}

export function renderLeagueName(text) {
  $('leagueName').textContent = text;
}

/**
 * @param {Array<{kind: 'info'|'warn'|'error', text: string}>} banners
 */
export function renderBanners(banners) {
  const host = $('banners');
  host.innerHTML = '';
  for (const banner of banners) {
    const el = document.createElement('div');
    el.className = `banner ${banner.kind}`;
    el.textContent = banner.text;
    host.appendChild(el);
  }
}

/** Appends a retry control to the last banner. Cleared by the next renderBanners. */
export function showRetryButton(onRetry) {
  const last = $('banners').lastElementChild;
  if (!last) return;

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'banner-retry';
  button.textContent = 'Retry';
  button.addEventListener('click', () => {
    button.disabled = true;
    button.textContent = 'Retrying…';
    onRetry();
  });
  last.appendChild(button);
}

/* ---------- recommendations ---------- */

export function renderRecommendations(result, { picksUntilMyTurn }) {
  const best = $('bestOverall');
  if (!result || !result.bestOverall) {
    best.innerHTML = '<div class="muted">No ranked players available.</div>';
    $('shortlist').innerHTML = '';
    $('bestByPosition').innerHTML = '';
    $('slipPanel').hidden = true;
    return;
  }

  const top = result.bestOverall;
  best.innerHTML = '';
  best.append(
    div('bo-name', `${top.player.name}`),
    div('bo-meta', `${top.player.pos} · ${top.player.team} · rank ${top.player.rank} · tier ${top.player.tier}`),
    div('bo-meta', `${top.riskLabel} — ${top.variance.label}`),
  );

  const list = $('shortlist');
  list.innerHTML = '';
  for (const c of result.shortlist.slice(0, 15)) {
    const li = document.createElement('li');
    li.append(
      span('sl-pos', c.player.pos),
      span('sl-name', `${c.starred ? '★ ' : ''}${c.player.name}`),
      riskBadge(c),
    );
    list.appendChild(li);
  }

  const byPos = $('bestByPosition');
  byPos.innerHTML = '';
  for (const pos of POSITION_ORDER) {
    const c = result.bestByPosition[pos];
    const li = document.createElement('li');
    if (!c) {
      li.append(span('bp-pos', pos), span('bp-name muted', pos === 'GK' ? 'not in rankings' : 'none left'));
    } else {
      li.append(span('bp-pos', pos), span('bp-name', c.player.name), riskBadge(c));
    }
    byPos.appendChild(li);
  }

  const slip = result.dontLetSlip;
  $('slipPanel').hidden = slip.length === 0;
  const slipList = $('dontLetSlip');
  slipList.innerHTML = '';
  for (const c of slip) {
    const li = document.createElement('li');
    li.append(
      span('', `${c.player.name} (${c.player.pos})`),
      span('slip-why', `${c.riskLabel} · ${c.variance.label}`),
    );
    slipList.appendChild(li);
  }

  if (picksUntilMyTurn == null) {
    // Risk is meaningless without knowing when I pick again; say so rather than
    // showing everyone as safe.
    best.append(div('bo-meta muted', `Survival risk unavailable — ${top.riskLabel}.`));
  }
}

function riskBadge(c) {
  const el = document.createElement('span');
  el.className = `risk ${c.risk}`;
  el.textContent = c.risk === 'high' && c.variance.level === 'high' ? 'high ?' : c.risk;
  el.title = `${c.riskLabel} — ${c.variance.label}`;
  return el;
}

/* ---------- board ---------- */

/**
 * @param {Object} input
 * @param {Array} input.players     Ranked players, best first.
 * @param {Set<string>} input.draftedPlayerIds
 * @param {Map<string, Object>} input.pickByPlayerId
 * @param {Object} input.marks      {starred: Set, flagged: Set}
 * @param {Object} input.filters    {pos, query, hideDrafted, groupByRound}
 * @param {number} input.teams
 * @param {number|null} input.myRosterId
 * @param {Array} [input.unranked]  Endgame fallback pool.
 */
export function renderBoard({
  players, draftedPlayerIds, pickByPlayerId, marks, filters, teams, myRosterId, unranked = [],
}) {
  const board = $('board');
  board.innerHTML = '';

  const query = filters.query.trim().toLowerCase();
  const visible = players.filter((p) => {
    if (filters.pos !== 'ALL' && p.pos !== filters.pos) return false;
    if (filters.hideDrafted && draftedPlayerIds.has(p.playerId)) return false;
    if (query && !p.name.toLowerCase().includes(query) && !p.team.toLowerCase().includes(query)) return false;
    return true;
  });

  if (visible.length === 0 && unranked.length === 0) {
    board.appendChild(div('unranked-note', 'No players match these filters.'));
    return;
  }

  let lastGroup = null;
  visible.forEach((player, i) => {
    const group = filters.groupByRound
      ? `Round ${Math.floor(i / teams) + 1}`
      : `Tier ${player.tier}`;

    if (group !== lastGroup) {
      board.appendChild(div(filters.groupByRound ? 'round-header' : 'tier-header', group));
      lastGroup = group;
    }
    board.appendChild(playerRow(player, { draftedPlayerIds, pickByPlayerId, marks, myRosterId }));
  });

  if (unranked.length) {
    board.appendChild(div(
      'unranked-note',
      'Ranked pool nearly exhausted — the players below come from Sleeper and have no consensus rank.',
    ));
    for (const player of unranked) {
      if (filters.pos !== 'ALL' && player.pos !== filters.pos) continue;
      if (query && !player.name.toLowerCase().includes(query)) continue;
      board.appendChild(playerRow(
        { ...player, rank: null, agg: null, tier: null },
        { draftedPlayerIds, pickByPlayerId, marks, myRosterId },
      ));
    }
  }
}

function playerRow(player, { draftedPlayerIds, pickByPlayerId, marks, myRosterId }) {
  const row = document.createElement('div');
  const drafted = draftedPlayerIds.has(player.playerId);
  const pick = pickByPlayerId.get(player.playerId);

  row.className = 'row';
  if (drafted) row.classList.add('drafted');
  if (pick && myRosterId != null && pick.rosterId === myRosterId) row.classList.add('mine');
  if (marks.starred.has(player.playerId)) row.classList.add('starred');
  if (marks.flagged.has(player.playerId)) row.classList.add('flagged');

  row.append(
    span('r-rank', player.rank ? String(player.rank) : '—'),
    span('r-name', player.name),
    span('r-team', player.team),
    span('r-pos', player.pos),
    span('r-agg', player.agg != null ? player.agg.toFixed(1) : ''),
  );

  if (drafted) {
    row.appendChild(span('r-by', pick ? `#${pick.pickNo} ${pick.teamName ?? ''}`.trim() : 'drafted'));
  } else {
    row.appendChild(markButtons(player, marks));
  }
  return row;
}

function markButtons(player, marks) {
  const wrap = document.createElement('div');
  wrap.className = 'marks';

  for (const [mark, glyph] of [['star', '★'], ['flag', '⚑']]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.mark = mark;
    button.dataset.playerId = player.playerId;
    button.textContent = glyph;
    const set = mark === 'star' ? marks.starred : marks.flagged;
    if (set.has(player.playerId)) button.classList.add('on');
    wrap.appendChild(button);
  }
  return wrap;
}

/* ---------- roster ---------- */

export function renderRoster({ needs, slots, bench, benchCount, benchRemaining }, { rosterLoaded }) {
  const summary = $('rosterSummary');
  if (!rosterLoaded) {
    summary.textContent = 'Connect to load.';
    $('slotList').innerHTML = '';
    $('needList').innerHTML = '';
    return;
  }

  const filled = slots.filter((s) => s.filledBy).length;
  summary.textContent = `${filled} of ${slots.length} starting slots filled`;

  const slotList = $('slotList');
  slotList.innerHTML = '';
  for (const slot of slots) {
    const li = document.createElement('li');
    if (!slot.filledBy) li.classList.add('empty');
    li.append(
      span('sl-slot', slot.slot.replace('_FLEX', ' flex')),
      span('sl-fill', slot.filledBy ? slot.filledBy.name : 'open'),
    );
    slotList.appendChild(li);
  }

  $('benchList').innerHTML = bench.length
    ? `Bench: <strong>${bench.map((p) => p.name).join(', ')}</strong> (${benchRemaining} of ${benchCount} free)`
    : `Bench: <strong>${benchRemaining} of ${benchCount} free</strong>`;

  const needList = $('needList');
  needList.innerHTML = '';
  const maxScore = Math.max(...needs.map((n) => n.score), 1);
  for (const need of needs) {
    const li = document.createElement('li');
    const bar = div('need-bar', '');
    const fill = document.createElement('span');
    fill.style.width = `${Math.round((need.score / maxScore) * 100)}%`;
    bar.appendChild(fill);
    li.append(
      span('need-pos', need.pos),
      bar,
      span('need-val', `${need.filled}/${need.required}`),
    );
    li.title = `dedicated open ${need.dedicatedRemaining}, flex share ${need.flexRemaining}, urgency ${need.score}`;
    needList.appendChild(li);
  }
}

export function renderGoalkeepers(options, { needed }) {
  const note = $('gkNote');
  const list = $('gkList');
  note.hidden = !needed;
  list.hidden = !needed;
  if (!needed) return;

  list.innerHTML = '';
  for (const gk of options) {
    const li = document.createElement('li');
    li.append(span('gk-team', gk.team), span('', gk.name));
    list.appendChild(li);
  }
}

/* ---------- pick log ---------- */

export function renderPickLog(picks, { myRosterId, teamNameByRosterId }) {
  const log = $('pickLog');
  log.innerHTML = '';
  for (const pick of [...picks].reverse().slice(0, 60)) {
    const li = document.createElement('li');
    if (pick.rosterId === myRosterId) li.classList.add('mine');
    li.append(
      span('pl-no', String(pick.pickNo)),
      span('pl-name', pick.name),
      span('pl-team', teamNameByRosterId.get(pick.rosterId) ?? `roster ${pick.rosterId}`),
    );
    log.appendChild(li);
  }
}

/* ---------- helpers ---------- */

function div(className, text) {
  const el = document.createElement('div');
  el.className = className;
  el.textContent = text;
  return el;
}

function span(className, text) {
  const el = document.createElement('span');
  if (className) el.className = className;
  el.textContent = text;
  return el;
}
