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
    $('mustPanel').hidden = true;
    return;
  }

  const top = result.bestOverall;
  best.innerHTML = '';
  best.append(
    div('bo-name', `${markGlyph(top.mark)}${top.player.name}`),
    div('bo-meta', top.player.rank
      ? `${top.player.pos} · ${top.player.team} · rank ${top.player.rank} · tier ${top.player.tier}`
      : `${top.player.pos} · ${top.player.team} · unranked`),
    div('bo-meta', (top.reasons ?? []).join(' · ')),
  );
  if (result.forcedGoalkeeper) {
    best.append(div('bo-meta forced', 'Final pick — only goalkeepers shown, a legal XI needs one.'));
  }

  // 🔒 players whose window has opened get their own pinned section above everything.
  const mustPanel = $('mustPanel');
  const mustList = $('mustDraft');
  mustPanel.hidden = !result.mustDraft?.length;
  mustList.innerHTML = '';
  for (const c of result.mustDraft ?? []) {
    const li = document.createElement('li');
    li.append(
      span('', `🔒 ${c.player.name} (${c.player.pos})`),
      span('slip-why', `${c.mustWindow?.reason ?? ''} · ${Math.round(c.survival * 100)}% survives`),
    );
    mustList.appendChild(li);
  }

  const list = $('shortlist');
  list.innerHTML = '';
  for (const c of result.shortlist.slice(0, 15)) {
    const li = document.createElement('li');
    const head = div('sl-head', '');
    head.append(
      span('sl-pos', c.player.pos),
      span('sl-name', `${markGlyph(c.mark)}${c.player.name}`),
      riskBadge(c),
    );
    li.append(head, span('sl-why', (c.reasons ?? []).join(' · ')));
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
      span('', `${markGlyph(c.mark)}${c.player.name} (${c.player.pos})`),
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

function markGlyph(mark) {
  const found = MARK_GLYPHS.find(([name]) => name === mark);
  return found ? `${found[1]} ` : '';
}

/**
 * The opponent model, shown rather than hidden — the recommendations lean on it, so it
 * has to be checkable against the pick feed at a glance.
 */
export function renderMarket(market, demand, { teamsAhead }) {
  const panel = $('marketPanel');
  panel.hidden = !market?.live;
  if (!market?.live) return;

  $('marketSummary').textContent = teamsAhead === 0
    ? 'You are on the clock.'
    : `${teamsAhead} pick${teamsAhead === 1 ? '' : 's'} before your turn.`;

  const wants = $('marketDemand');
  wants.innerHTML = '';
  for (const { pos, share } of demand) {
    const li = document.createElement('li');
    const bar = div('need-bar', '');
    const fill = document.createElement('span');
    fill.style.width = `${Math.round(share * 100)}%`;
    bar.appendChild(fill);
    li.append(span('need-pos', pos), bar, span('need-val', `${Math.round(share * 100)}%`));
    li.title = `Chance an average pick before your turn goes on a ${pos}`;
    wants.appendChild(li);
  }

  const runs = $('marketRuns');
  runs.innerHTML = '';
  const rates = Object.entries(market.runRates).sort((a, b) => b[1] - a[1]);
  runs.textContent = market.sampleSize === 0
    ? 'No picks yet.'
    : `Last ${market.sampleSize} picks: ${rates
      .filter(([, v]) => v > 0)
      .map(([pos, v]) => `${pos} ${Math.round(v * 100)}%`)
      .join(' · ')}`;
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
  const mark = marks.get(player.playerId);
  if (mark) row.classList.add(`mark-${mark}`);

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

/** One scale, strongest to weakest: lock in → lean toward → lean away → never. */
export const MARK_GLYPHS = [
  ['must', '🔒', 'Must draft'],
  ['star', '★', 'Lean toward'],
  ['flag', '⚑', 'Lean away'],
  ['never', '🚫', 'Do not draft'],
];

function markButtons(player, marks) {
  const wrap = document.createElement('div');
  wrap.className = 'marks';
  const current = marks.get(player.playerId);

  for (const [mark, glyph, title] of MARK_GLYPHS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.mark = mark;
    button.dataset.playerId = player.playerId;
    button.textContent = glyph;
    button.title = title;
    if (current === mark) button.classList.add('on');
    wrap.appendChild(button);
  }
  return wrap;
}

/* ---------- roster ---------- */

export function renderRoster({ needs, slots, bench, benchCount, benchRemaining, benchOverflow, gkDeferred }, { rosterLoaded }) {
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
    const openLabel = slot.slot === 'GK' && gkDeferred ? 'reserved for last pick' : 'open';
    li.append(
      span('sl-slot', slot.slot.replace('_FLEX', ' flex')),
      span('sl-fill', slot.filledBy ? slot.filledBy.name : openLabel),
    );
    slotList.appendChild(li);
  }

  const benchTail = benchOverflow
    ? `<strong class="over">${benchOverflow} over capacity</strong> — a starting slot went unfilled`
    : `${benchRemaining} of ${benchCount} free`;
  $('benchList').innerHTML = bench.length
    ? `Bench: <strong>${bench.map((p) => p.name).join(', ')}</strong> (${benchTail})`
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
    if (need.deferred) li.classList.add('deferred');
    li.title = need.deferred
      ? 'Held at zero until your last pick — see the GK note below'
      : `dedicated open ${need.dedicatedRemaining}, flex share ${need.flexRemaining}, urgency ${need.score}`;
    needList.appendChild(li);
  }
}

export function renderGoalkeepers(options, { needed, deferred, forced }) {
  const note = $('gkNote');
  const list = $('gkList');
  note.hidden = !needed;
  list.hidden = !needed;
  if (!needed) return;

  note.textContent = forced
    ? 'Final pick — you still need a keeper for a legal XI. Take one of these.'
    : deferred
      ? 'Reserved for your last pick. 122 keepers are available and the league takes at most 8, so waiting costs nothing — GK is kept out of the need maths until then.'
      : 'The consensus rankings contain no goalkeepers, so nothing here is ranked. Listed by Sleeper popularity — the call is yours.';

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
