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
 * @param {Object} input.filters    {pos, query, hideDrafted, groupByRound, article}
 * @param {number} input.teams
 * @param {number|null} input.myRosterId
 * @param {Array} [input.unranked]  Endgame fallback pool.
 * @param {Map<string, Object>} [input.articleDataByPlayerId]  Neutral article-mention info.
 * @param {Map<string, Object>} [input.articlesById]  For titles in the expanded mention detail.
 * @param {number|null} [input.highDisagreementThreshold]
 * @param {Set<string>} [input.expandedPlayerIds]  Rows currently showing their mention detail.
 */
export function renderBoard({
  players, draftedPlayerIds, pickByPlayerId, marks, filters, teams, myRosterId, unranked = [],
  articleDataByPlayerId = new Map(), articlesById = new Map(), highDisagreementThreshold = null,
  expandedPlayerIds = new Set(),
}) {
  const board = $('board');
  board.innerHTML = '';

  const article = filters.article ?? {};
  const query = filters.query.trim().toLowerCase();
  const visible = players.filter((p) => {
    if (filters.pos !== 'ALL' && !matchesPositionFilter(p, filters.pos)) return false;
    if (filters.hideDrafted && draftedPlayerIds.has(p.playerId)) return false;
    if (query && !p.name.toLowerCase().includes(query) && !p.team.toLowerCase().includes(query)) return false;

    const entry = articleDataByPlayerId.get(p.playerId);
    if (article.mentioned && !entry) return false;
    if (article.staleRisk && !entry?.stale_risk) return false;
    if (article.conflicts && !entry?.conflict) return false;
    if (article.highDisagreement && !(
      entry?.spread != null && highDisagreementThreshold != null && entry.spread >= highDisagreementThreshold
    )) return false;

    return true;
  });

  if (visible.length === 0 && unranked.length === 0) {
    board.appendChild(div('unranked-note', 'No players match these filters.'));
    return;
  }

  const rowOpts = { draftedPlayerIds, pickByPlayerId, marks, myRosterId, articleDataByPlayerId, expandedPlayerIds };

  let lastGroup = null;
  visible.forEach((player, i) => {
    const group = filters.groupByRound
      ? `Round ${Math.floor(i / teams) + 1}`
      : `Tier ${player.tier}`;

    if (group !== lastGroup) {
      board.appendChild(div(filters.groupByRound ? 'round-header' : 'tier-header', group));
      lastGroup = group;
    }
    board.appendChild(playerRow(player, rowOpts));
    appendMentionDetail(board, player, articleDataByPlayerId, articlesById, expandedPlayerIds);
  });

  if (unranked.length) {
    board.appendChild(div(
      'unranked-note',
      'Ranked pool nearly exhausted — the players below come from Sleeper and have no consensus rank.',
    ));
    for (const player of unranked) {
      if (filters.pos !== 'ALL' && !matchesPositionFilter(player, filters.pos)) continue;
      if (query && !player.name.toLowerCase().includes(query)) continue;
      board.appendChild(playerRow({ ...player, rank: null, agg: null, tier: null }, rowOpts));
    }
  }
}

function appendMentionDetail(board, player, articleDataByPlayerId, articlesById, expandedPlayerIds) {
  if (!expandedPlayerIds.has(player.playerId)) return;
  const entry = articleDataByPlayerId.get(player.playerId);
  if (!entry) return;
  board.appendChild(mentionDetail(entry, articlesById));
}

/** "M" for a single-position player, "D/M" for a Sleeper dual-eligible one (e.g. Szoboszlai). */
function dualPositionLabel(player) {
  return player.positions?.length > 1 ? player.positions.join('/') : player.pos;
}

/** A D/M filter tab should also surface dual-eligible players whose primary pos is the other one. */
function matchesPositionFilter(player, filterPos) {
  return player.pos === filterPos || !!player.positions?.includes(filterPos);
}

function playerRow(player, { draftedPlayerIds, pickByPlayerId, marks, myRosterId, articleDataByPlayerId, expandedPlayerIds }) {
  const row = document.createElement('div');
  const drafted = draftedPlayerIds.has(player.playerId);
  const pick = pickByPlayerId.get(player.playerId);

  row.className = 'row';
  row.dataset.playerId = player.playerId ?? '';
  if (drafted) row.classList.add('drafted');
  if (pick && myRosterId != null && pick.rosterId === myRosterId) row.classList.add('mine');
  const mark = marks.get(player.playerId);
  if (mark) row.classList.add(`mark-${mark}`);

  row.append(
    span('r-rank', player.rank ? String(player.rank) : '—'),
    span('r-name', player.name),
    span('r-team', player.team),
    span('r-pos', dualPositionLabel(player)),
    span('r-agg', player.agg != null ? player.agg.toFixed(1) : ''),
    mentionBadge(player, articleDataByPlayerId, expandedPlayerIds),
  );

  if (drafted) {
    row.appendChild(span('r-by', pick ? `#${pick.pickNo} ${pick.teamName ?? ''}`.trim() : 'drafted'));
  } else {
    row.appendChild(markButtons(player, marks));
  }
  return row;
}

/**
 * 📄N — neutral, never implies a verdict. 🕒/❗ ride along when the article layer flagged the
 * player as possibly-stale or named on both sides of an argument; both are informational only.
 */
function mentionBadge(player, articleDataByPlayerId, expandedPlayerIds) {
  const entry = articleDataByPlayerId?.get(player.playerId);
  if (!entry) return span('r-mentions', '');

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'r-mentions';
  if (expandedPlayerIds?.has(player.playerId)) button.classList.add('open');
  button.dataset.mentionToggle = player.playerId;
  button.title = 'Article mentions — click to expand';

  const parts = [`📄${entry.mention_count}`];
  if (entry.stale_risk) parts.push('🕒');
  if (entry.conflict) parts.push('❗');
  button.textContent = parts.join(' ');
  return button;
}

function mentionDetail(entry, articlesById) {
  const wrap = document.createElement('div');
  wrap.className = 'row-detail';

  for (const m of entry.mentions ?? []) {
    const block = document.createElement('div');
    block.className = 'rd-mention';

    const titleBtn = document.createElement('button');
    titleBtn.type = 'button';
    titleBtn.className = 'rd-title';
    titleBtn.dataset.articleJump = m.article_id;
    titleBtn.textContent = articlesById.get(m.article_id)?.title ?? m.article_id;

    block.append(titleBtn, span('rd-tint', m.tint));
    block.appendChild(div('rd-text', m.text));
    wrap.appendChild(block);
  }

  if (entry.stale_risk && entry.transfer_note) {
    wrap.appendChild(div('rd-flag', `🕒 Also named in the transfers roundup — earlier takes may predate it: ${entry.transfer_note}`));
  }
  if (entry.conflict) {
    wrap.appendChild(div('rd-flag', '❗ Named in both a positive- and a negative-tinted article — the disagreement is surfaced, not resolved.'));
  }
  if (entry.spread != null) {
    wrap.appendChild(div('rd-spread', `Analyst spread: ${entry.spread}`));
  }

  return wrap;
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

/* ---------- articles page ---------- */

/**
 * @param {Array} articles  Sorted/grouped already (see js/articles.js sortedArticles).
 */
export function renderArticlesPage(articles) {
  const host = $('articleCards');
  host.innerHTML = '';

  if (!articles.length) {
    host.appendChild(div('muted', 'No articles found — run tools/build_targets.py after pasting some into content/.'));
    return;
  }

  for (const article of articles) {
    const card = document.createElement('div');
    card.className = `article-card tint-${article.tint}`;
    card.dataset.articleId = article.id;

    const head = div('ac-head', '');
    head.append(span('ac-title', article.title), span('ac-tint', article.tint));
    card.appendChild(head);

    if (article.has_summary) {
      const list = document.createElement('ul');
      list.className = 'article-summary';
      for (const bullet of article.summary ?? []) {
        const li = document.createElement('li');
        li.textContent = bullet;
        list.appendChild(li);
      }
      card.appendChild(list);
    } else {
      card.appendChild(div('ac-pending', `summary pending — content/${article.id}.summary.md not found`));
    }

    const chips = div('article-chips', '');
    for (const name of article.mentions ?? []) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.dataset.playerJump = name;
      chip.textContent = name;
      chips.appendChild(chip);
    }
    card.appendChild(chips);

    host.appendChild(card);
  }
}

/** Toggles the Board/Articles/Analysis nav — same `hidden`-attribute idiom as the existing panels. */
export function setView(view) {
  $('boardPage').hidden = view !== 'board';
  $('articlesPage').hidden = view !== 'articles';
  $('analysisPage').hidden = view !== 'analysis';
  for (const button of document.querySelectorAll('#pageNav button[data-view]')) {
    button.classList.toggle('active', button.dataset.view === view);
  }
}

/* ---------- analysis page ---------- */

const GRADE_TIER_CLASS = { '+': 'a', A: 'a', B: 'b', C: 'c', D: 'd', F: 'f' };

/** First letter of the grade decides the badge color; the whole string (A+, B, ...) is the label. */
function gradeTierClass(grade) {
  return GRADE_TIER_CLASS[grade?.[0]] ?? 'c';
}

/** Rank 1 of 8 fills the bar; rank 8 leaves it nearly empty. GK has no ranking to show. */
function positionBar(pos, strength) {
  const row = document.createElement('li');
  row.appendChild(span('an-pos', pos));

  if (pos === 'GK' || !strength) {
    row.appendChild(span('an-unranked', 'unranked — pure lottery'));
    return row;
  }

  const track = div('an-bar-track', '');
  const fill = span('', '');
  fill.style.width = `${((9 - strength.leagueRank) / 8) * 100}%`;
  track.appendChild(fill);
  row.appendChild(track);
  row.appendChild(span('an-pos-rank', `#${strength.leagueRank} in league`));
  return row;
}

/** "M" for a single-position pick, "D/M" for a dual-eligible one — pick entries carry `position`, not `pos`. */
function pickPositionLabel(pick) {
  return pick.positions?.length > 1 ? pick.positions.join('/') : pick.position;
}

/** A team card's expanded detail: every pick they made, in the order they made it. */
function teamRosterList(picks) {
  const list = document.createElement('ol');
  list.className = 'an-roster';
  for (const pick of picks) {
    const li = document.createElement('li');
    li.append(
      span('ar-round', `R${pick.round}`),
      span('ar-no', `#${pick.pickNo}`),
      span('ar-name', pick.name),
      span('ar-team', pick.team),
      span('ar-pos', pickPositionLabel(pick)),
    );
    list.appendChild(li);
  }
  return list;
}

/**
 * @param {{
 *   complete: boolean,
 *   teams: Array,
 *   draftSteal: Object|null,
 *   draftReach: Object|null,
 *   teamNameByRosterId: Map<number, string>,
 *   leagueSummary: string,
 *   blurbByRosterId: Map<number, string>,
 *   expandedTeamIds: Set<number>,
 * }} data
 */
export function renderAnalysisPage(data) {
  const host = $('analysisCards');
  host.innerHTML = '';

  if (!data?.complete) {
    host.appendChild(div('muted', 'Draft grades show up once the draft is complete — come back after the last pick.'));
    return;
  }

  if (data.leagueSummary || data.draftSteal || data.draftReach) {
    const summary = div('analysis-summary', '');
    if (data.leagueSummary) summary.appendChild(div('as-text', data.leagueSummary));
    const facts = div('as-facts', '');
    if (data.draftSteal) {
      facts.appendChild(div('as-fact steal', `🔥 Steal of the draft: ${data.draftSteal.name} — rank ${data.draftSteal.rank}, taken pick ${data.draftSteal.pickNo} (round ${data.draftSteal.round}) by ${data.teamNameByRosterId.get(data.draftSteal.rosterId) ?? `roster ${data.draftSteal.rosterId}`}`));
    }
    if (data.draftReach) {
      facts.appendChild(div('as-fact reach', `🙈 Reach of the draft: ${data.draftReach.name} — rank ${data.draftReach.rank}, taken pick ${data.draftReach.pickNo} (round ${data.draftReach.round}) by ${data.teamNameByRosterId.get(data.draftReach.rosterId) ?? `roster ${data.draftReach.rosterId}`}`));
    }
    summary.appendChild(facts);
    host.appendChild(summary);
  }

  const grid = div('analysis-cards', '');
  for (const team of data.teams) {
    const name = data.teamNameByRosterId.get(team.rosterId) ?? `Roster ${team.rosterId}`;
    const expanded = data.expandedTeamIds?.has(team.rosterId) ?? false;
    const card = document.createElement('div');
    card.className = `analysis-card clickable tier-${gradeTierClass(team.grade)}`;
    card.dataset.teamId = String(team.rosterId);

    const head = div('an-head', '');
    head.appendChild(span('an-grade', team.grade));
    const headText = div('an-head-text', '');
    headText.appendChild(div('an-name', name));
    headText.appendChild(div('an-record', `Projected ${team.record.wins}-${team.record.losses}`));
    head.appendChild(headText);
    card.appendChild(head);

    const posList = document.createElement('ul');
    posList.className = 'an-pos-list';
    for (const pos of POSITION_ORDER) posList.appendChild(positionBar(pos, team.positionStrength[pos]));
    card.appendChild(posList);

    if (team.steal) {
      card.appendChild(div('an-fact steal', `🔥 ${team.steal.name} — rank ${team.steal.rank}, round ${team.steal.round} (pick ${team.steal.pickNo})`));
    }
    if (team.reach) {
      card.appendChild(div('an-fact reach', `🙈 ${team.reach.name} — rank ${team.reach.rank}, round ${team.reach.round} (pick ${team.reach.pickNo})`));
    }

    const blurb = data.blurbByRosterId?.get(team.rosterId);
    card.appendChild(div('an-blurb', blurb || 'Recap pending.'));

    card.appendChild(div('an-toggle-hint', expanded ? 'Hide draft order ▾' : 'Show draft order ▸'));
    if (expanded) card.appendChild(teamRosterList(team.picks));

    grid.appendChild(card);
  }
  host.appendChild(grid);
}

/** Scrolls a board row into view and gives it a brief highlight pulse — the "jump" landing. */
export function flashRow(playerId) {
  const row = document.querySelector(`.row[data-player-id="${playerId}"]`);
  if (!row) return;
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  row.classList.add('jump-highlight');
  setTimeout(() => row.classList.remove('jump-highlight'), 1400);
}

/** Scrolls an article card into view — the reverse jump, from a row-detail mention to its card. */
export function flashArticleCard(articleId) {
  const card = document.querySelector(`.article-card[data-article-id="${articleId}"]`);
  if (!card) return;
  card.scrollIntoView({ block: 'center', behavior: 'smooth' });
  card.classList.add('jump-highlight');
  setTimeout(() => card.classList.remove('jump-highlight'), 1400);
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
