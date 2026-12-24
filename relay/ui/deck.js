/* The deck around the work flow: the headline number, the last 12 hours, the worker lanes and the
   parallel runs. Everything here is drawn from the state Relay already has; nothing is estimated. */
(() => {
'use strict';
const HOUR = 3600000;
let still = () => false;

/* A changed line comes in softly. Its letters are never scrambled: that read as loading. */
window.decode = node => {
  if (still() || !node.isConnected) return;
  for (const a of node.getAnimations()) if (a.id === 'changed') a.cancel();
  node.animate([{ opacity: .3 }, { opacity: 1 }], { id: 'changed', duration: 200, easing: 'ease-out' });
};

/* Digits that roll to their new value. Only the columns that change move. */
function odometer(node, value) {
  const text = String(value);
  if (node.dataset.value === text) return;
  node.dataset.value = text;
  node.setAttribute('aria-label', text);
  while (node.children.length > text.length) node.firstElementChild.remove();
  while (node.children.length < text.length) {
    const col = document.createElement('span');
    col.className = 'odo-col'; col.setAttribute('aria-hidden', 'true');
    col.innerHTML = '<span class="odo-reel">' + '0123456789'.split('').map(n => `<b>${n}</b>`).join('') + '</span>';
    node.prepend(col);
  }
  [...text].forEach((ch, i) => { node.children[i].firstElementChild.style.setProperty('--n', ch); });
}

/* Children matched by key: kept nodes keep their running animations, new ones enter, old ones leave. */
function sync(parent, items, make, update) {
  const kept = parent._kept || (parent._kept = new Map());
  const keys = new Set(items.map(i => i.key));
  for (const [key, node] of kept) if (!keys.has(key)) { node.remove(); kept.delete(key); }
  items.forEach((item, i) => {
    let node = kept.get(item.key);
    // Only what is new to a list already on screen moves in.
    if (!node) {
      node = make(item); kept.set(item.key, node);
      if (parent._drawn && parent.offsetParent) { const n = node; n.classList.add('enter'); setTimeout(() => n.classList.remove('enter'), 450); }
    }
    if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] || null);
    update(node, item, i);
  });
  parent._drawn = true;
}
const el = (tag, cls, html) => { const n = document.createElement(tag); if (cls) n.className = cls; if (html != null) n.innerHTML = html; return n; };
const put = (node, text) => { if (node.textContent !== text) node.textContent = text; };
const compact = n => n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k' : String(n);
const took = ms => ms == null ? '–' : ms < 60000 ? (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + '초' : ms < HOUR ? Math.floor(ms / 60000) + '분 ' + String(Math.floor(ms % 60000 / 1000)).padStart(2, '0') + '초' : Math.floor(ms / HOUR) + '시간 ' + Math.floor(ms % HOUR / 60000) + '분';
const LIVE = new Set(['running', 'queued']);
const BAD = new Set(['failed', 'lost', 'quota_stopped', 'busy', 'denied', 'truncated', 'timeout']);
const phase = s => s === 'running' ? 'run' : s === 'queued' || s === 'waiting' ? 'wait' : BAD.has(s) ? 'bad' : 'done';
/* Lanes drawn in one colour are one stack in the chart. */
const STACK = ['deepseek', 'claude', 'openai', 'google', 'cos', 'ais', 'api', 'dot'];

window.createDeck = ({ root, esc, markSVG, icon, lanes, destMark, fmt, leadLine, pair, pct, pctText, span, lv, isReduced, focusLane, open, openLead, pickLane }) => {
  still = isReduced;
  const $ = s => root.querySelector(s);
  const color = lane => (lanes[lane] || lanes.other).color;
  const tone = lane => `var(--${color(lane)})`;
  const chart = $('#hero-chart'), tip = $('#hero-tip');
  let focused = '', bins = null, opened = new Set(), shut = new Set();

  function laneRows(S, now) {
    const f = S.fleet || {};
    const bucket = f.bucket_ms || 1800000;
    const since = f.since || Math.floor(now / bucket) * bucket - 23 * bucket;
    const rows = (f.lanes || []).map(l => ({ ...l }));
    // AI Studio keeps its own 24-hour record; the same 12 hours are cut from it here.
    const ais = (S.channels || []).filter(r => r.channel === 'ais' && (r.started_at >= since || r.state === 'running'));
    if (ais.length) {
      const times = ais.filter(r => r.state === 'done' && r.ended_at).map(r => r.ended_at - r.started_at).sort((a, b) => a - b);
      const buckets = Array(24).fill(0);
      for (const r of ais) { const i = Math.floor((r.started_at - since) / bucket); if (i >= 0) buckets[Math.min(23, i)]++; }
      rows.push({ lane: 'ais', runs: ais.length, running: ais.filter(r => r.state === 'running').length, failed: ais.filter(r => BAD.has(r.state)).length, p50_ms: times[times.length >> 1] ?? null, tokens: null, buckets });
    }
    return { rows, since, bucket };
  }

  /* ---------- headline ---------- */
  function headline(S, rows, stale) {
    const running = S.dispatches.filter(d => d.state === 'running');
    const swarm = (S.fleet?.runs || []).filter(r => r.state === 'running' && r.swarm).reduce((n, r) => n + Math.max(0, r.tasks.filter(t => t.state === 'running').length - 1), 0);
    const n = stale ? 0 : running.length + swarm;
    odometer($('#hero-num'), n);
    const busy = S.leads.filter(l => l.state === 'working').length;
    put($('#hero-unit'), stale ? '신호 끊김' : `갈래 진행 중 · 일하는 세션 ${busy}`);
    const runs = rows.reduce((s, r) => s + r.runs, 0), failed = rows.reduce((s, r) => s + r.failed, 0), tokens = rows.reduce((s, r) => s + (r.tokens || 0), 0);
    put($('#hero-sub'), [`12시간 ${runs.toLocaleString('en-US')}건`, tokens && `출력 ${compact(tokens)} 토큰`, runs && `실패 ${(failed / runs * 100).toFixed(failed && failed / runs < .1 ? 1 : 0)}%`].filter(Boolean).join(' · '));
  }

  /* ---------- subscriptions: the 5-hour and weekly limits, with the nearer reset in words ---------- */
  const PLAN = { claude: 'Claude', openai: 'Codex', google: '안티그래비티' };
  function plans(S, now) {
    const list = S.accounts.map(a => ({ key: a.vendor, a: a.vendor === 'google' ? { ...a, windows: (a.windows || []).filter(w => !w.label.startsWith('웹')) } : a }));
    sync($('#hero-quota'), list, it => el('div', 'plan', `<span class="cap">${PLAN[it.key]}</span><b></b><span class="gauge"><i></i></span><span class="gauge week"><i></i></span><small></small>`), (n, { a }) => {
      const [five, week] = pair(a), both = [five, week].filter(Boolean);
      const words = both.map(w => `${w.label} ${pctText(w)}`).join(' · ') || a.note || '숫자 없음';
      n.title = words; n.setAttribute('aria-label', words);
      const head = n.querySelector('b'), html = both.map(w => `<span class="${lv(pct(w))}">${pctText(w)}</span>`).join('<i>/</i>') || '–';
      if (head._html !== html) { head._html = html; head.innerHTML = html; }
      [five, week].forEach((w, i) => { const g = n.querySelectorAll('.gauge i')[i]; g.style.width = (w ? pct(w) : 0).toFixed(1) + '%'; g.className = w ? lv(pct(w)) : ''; });
      const top = both.filter(w => w.resets_at > now).sort((x, y) => x.resets_at - y.resets_at)[0];
      put(n.querySelector('small'), top ? `${span(top.resets_at - now)} 뒤 초기화` : '');
    });
  }

  /* ---------- the last 12 hours ---------- */
  function hours(rows, since, bucket) {
    const stacks = STACK.map(c => ({ c, lanes: rows.filter(r => color(r.lane) === c) })).filter(s => s.lanes.length);
    bins = Array.from({ length: 24 }, (_, i) => {
      const parts = stacks.map(s => ({ c: s.c, lanes: s.lanes, n: s.lanes.reduce((n, l) => n + (l.buckets[i] || 0), 0) })).filter(p => p.n);
      return { at: since + i * bucket, end: since + (i + 1) * bucket, parts, total: parts.reduce((n, p) => n + p.n, 0) };
    });
    const max = Math.max(1, ...bins.map(b => b.total)), peak = bins.findIndex(b => b.total === max);
    const box = chart.querySelector('.bars');
    sync(box, bins.map((b, i) => ({ key: String(b.at), b, i })), () => el('span', 'bar'), (node, { b, i }) => {
      node.style.setProperty('--i', i);
      node.dataset.i = i;
      node.classList.toggle('peak', i === peak && max > 1);
      sync(node, b.parts.map(p => ({ key: p.c, p })), it => { const s = el('i'); s.style.background = `var(--${it.p.c})`; return s; }, (s, it) => {
        s.style.height = (it.p.n / max * 100).toFixed(2) + '%';
        s.classList.toggle('dim', !!focused && color(focused) !== it.p.c);
      });
    });
    put(chart.querySelector('.peak-word'), max > 1 ? `최대 ${max}건` : '');
    chart.classList.toggle('empty', bins.every(b => !b.total));
  }
  const clock = t => new Date(t).toTimeString().slice(0, 5);
  chart.addEventListener('pointermove', e => {
    const bar = e.target.closest('.bar');
    const b = bar && bins?.[+bar.dataset.i];
    if (!b) { tip.hidden = true; return; }
    const html = `<strong>${clock(b.at)} – ${clock(b.end)}</strong>` + (b.parts.map(p => `<span><i style="background:var(--${p.c})"></i>${esc(p.lanes.filter(l => l.buckets[b.i ?? +bar.dataset.i]).map(l => lanes[l.lane].label).join(' · '))}<b>${p.n}</b></span>`).join('') || '<span>기록 없음</span>');
    if (tip._html !== html) { tip._html = html; tip.innerHTML = html; }
    tip.hidden = false;
    const box = chart.getBoundingClientRect(), r = bar.getBoundingClientRect();
    tip.style.left = Math.max(4, Math.min(box.width - tip.offsetWidth - 4, r.left - box.left + r.width / 2 - tip.offsetWidth / 2)) + 'px';
  });
  chart.addEventListener('pointerleave', () => { tip.hidden = true; });

  /* ---------- worker lanes ---------- */
  function routes(rows) {
    const total = rows.reduce((n, r) => n + r.runs, 0) || 1;
    const sorted = [...rows].sort((a, b) => (b.running > 0) - (a.running > 0) || b.runs - a.runs);
    const box = $('#routes');
    const before = new Map([...box.children].map(n => [n, n.offsetTop]));
    sync(box, sorted.map(r => ({ key: r.lane, r })), it => {
      const n = el('button', 'route', `<i class="r-dot"></i><span class="r-name">${esc(lanes[it.r.lane].label)}<em></em></span><span class="r-share"><i></i></span><span class="r-n"></span><span class="r-t"></span><span class="r-f"></span>`);
      n.type = 'button'; n.dataset.lane = it.r.lane; n.style.setProperty('--tone', tone(it.r.lane));
      return n;
    }, (n, { r }) => {
      const share = Math.round(r.runs / total * 100), fail = r.runs ? r.failed / r.runs * 100 : 0;
      n.classList.toggle('live', r.running > 0);
      n.classList.toggle('dim', !!focused && focused !== r.lane);
      n.querySelector('.r-share i').style.width = Math.max(4, r.runs / total * 100).toFixed(1) + '%';
      put(n.querySelector('.r-name em'), r.running ? String(r.running) : '');
      put(n.querySelector('.r-n'), String(r.runs));
      put(n.querySelector('.r-t'), took(r.p50_ms));
      const f = n.querySelector('.r-f');
      put(f, fail ? fail.toFixed(fail < 10 ? 1 : 0) + '%' : '0%');
      f.classList.toggle('bad', fail >= 20);
      const words = `${lanes[r.lane].label} · 12시간 ${r.runs}건(${share}%) · 도는 중 ${r.running} · 걸린 시간 가운데 값 ${took(r.p50_ms)} · 실패 ${r.failed}건`;
      n.title = words; n.setAttribute('aria-label', words);
    });
    if (!still()) for (const [n, top] of before) {
      const shift = n.isConnected ? top - n.offsetTop : 0;
      if (shift) n.animate([{ transform: `translateY(${shift}px)` }, { transform: 'none' }], { duration: 420, easing: 'cubic-bezier(.32,.72,0,1)' });
    }
    $('#routes-empty').hidden = rows.length > 0;
  }
  function setFocus(lane) {
    if (focused === lane) return;
    focused = lane;
    focusLane(lane);
    for (const n of $('#routes').children) n.classList.toggle('dim', !!lane && n.dataset.lane !== lane);
    for (const s of chart.querySelectorAll('.bar i')) s.classList.toggle('dim', !!lane && s.style.background !== `var(--${color(lane)})`);
  }
  $('#routes').addEventListener('pointerover', e => setFocus(e.target.closest('.route')?.dataset.lane || ''));
  $('#routes').addEventListener('pointerleave', () => setFocus(''));
  $('#routes').addEventListener('focusin', e => setFocus(e.target.closest('.route')?.dataset.lane || ''));
  $('#routes').addEventListener('focusout', () => setFocus(''));
  $('#routes').addEventListener('click', e => { const r = e.target.closest('.route'); if (r) { setFocus(''); pickLane(r.dataset.lane); } });

  /* ---------- parallel runs: a session, the pieces it sent out, and the steps of each ---------- */
  const RECENT = 4 * 60000;
  function gather(S, now, only) {
    const runs = new Map((S.fleet?.runs || []).map(r => [r.id, r]));
    const leads = new Map([...S.leads, ...(S.sourceRows || [])].map(l => [l.id, l]));
    const groups = new Map();
    for (const d of S.dispatches) {
      if (only ? d.dest.key !== only : !(LIVE.has(d.state) || now - (d.ended_at || 0) < RECENT)) continue;
      const lead = leads.get(d.from_lead), known = lead && !lead.unlinked;
      const key = known ? lead.id : 'unknown';
      if (!groups.has(key)) groups.set(key, { key, lead: known ? lead : null, items: [] });
      groups.get(key).items.push({ d, run: runs.get(d.id) || null });
    }
    const order = { run: 0, bad: 1, wait: 2, done: 3 };
    const list = [...groups.values()];
    for (const g of list) {
      g.items.sort((a, b) => order[phase(a.d.state)] - order[phase(b.d.state)] || b.d.started_at - a.d.started_at);
      g.running = g.items.filter(i => i.d.state === 'running').length;
      g.at = Math.max(...g.items.map(i => i.d.started_at));
    }
    return list.sort((a, b) => b.running - a.running || b.at - a.at).slice(0, only ? 3 : 6);
  }
  const STATE = { run: '<span class="spin" aria-hidden="true"></span>', wait: '<span class="hollow" aria-hidden="true"></span>', done: '', bad: '' };
  const stateMark = p => p === 'done' ? icon('check', 12, 'ic tick') : p === 'bad' ? icon('x', 12, 'ic cross') : STATE[p];
  function setPhase(node, p) {
    if (node.dataset.phase === p) return;
    const was = node.dataset.phase;
    node.dataset.phase = p;
    const mark = node.querySelector(':scope > .t-head > .t-state');
    mark.innerHTML = stateMark(p);
    if (was && !still()) mark.animate([{ transform: 'scale(.3)', opacity: 0 }, { transform: 'scale(1.35)', opacity: 1, offset: .6 }, { transform: 'none' }], { duration: 420, easing: 'cubic-bezier(.22,1.08,.36,1)' });
  }
  function line(node, text) {
    if (node._text === text) return;
    const first = node._text === undefined;
    node._text = text; clearInterval(node._decode); node.textContent = text;
    if (!first) window.decode(node);
  }
  function timer(node, start, end, now) {
    if (end) { delete node.dataset.since; put(node, took(end - start)); }
    else { node.dataset.since = start; put(node, fmt(now - start)); }
  }
  const stepNode = () => el('li', 'step', '<span class="s-ic"></span><span class="s-tx"></span>');
  function steps(box, list, moving, most = 3) {
    const shownSteps = list.slice(-most);
    sync(box, shownSteps.map((s, i) => ({ key: s.at + s.label, s, last: i === shownSteps.length - 1 })), stepNode, (n, { s, last }) => {
      const ic = n.querySelector('.s-ic');
      if (ic.dataset.k !== s.kind) { ic.dataset.k = s.kind; ic.innerHTML = icon(s.kind, 12); }
      line(n.querySelector('.s-tx'), s.label);
      n.classList.toggle('now', last && moving);
    });
  }
  function leaf(kind) {
    return el('li', 'twig ' + kind, `<button type="button" class="t-head"><span class="t-state"></span><span class="t-name"></span><span class="t-time"></span></button><ul class="t-steps"></ul>`);
  }
  function fold(node, key, wantOpen) {
    const isOpen = opened.has(key) || (wantOpen && !shut.has(key));
    node.classList.toggle('open', isOpen);
    node.dataset.fold = key; node.dataset.auto = wantOpen ? '1' : '';
    node.firstElementChild.setAttribute('aria-expanded', String(isOpen));
    return isOpen;
  }
  function taskRow(n, { t, run }) {
    const p = phase(t.state);
    setPhase(n, p);
    line(n.querySelector('.t-name'), t.label || t.id);
    n.querySelector('.t-name').title = t.label ? `${t.id} · ${t.label}` : t.id;
    put(n.querySelector('.t-time'), p === 'done' || p === 'bad' ? (t.reason || took(t.elapsed_ms)) : t.turn ? `${t.turn}${t.max_turns ? '/' + t.max_turns : ''}턴` : '기록 전');
    fold(n, run.id + '/' + t.id, p === 'run');
    // One line per task of a swarm: what it does now. A single run shows its last three.
    steps(n.querySelector('.t-steps'), t.steps, p === 'run', p === 'run' && !opened.has(run.id + '/' + t.id) ? 1 : 5);
  }
  function branch(n, { d, run }, now, stale) {
    const p = stale && d.state === 'running' ? 'wait' : phase(d.state);
    n.style.setProperty('--tone', tone(d.lane));
    setPhase(n, p);
    const swarm = run?.swarm;
    line(n.querySelector(':scope > .t-head > .t-name'), d.task || d.model || d.dest.label);
    timer(n.querySelector(':scope > .t-head > .t-time'), d.started_at, LIVE.has(d.state) ? 0 : d.ended_at || d.started_at, now);
    if (d.state === 'queued') { const t = n.querySelector(':scope > .t-head > .t-time'); delete t.dataset.since; put(t, '대기'); }
    const meta = n.querySelector('.t-meta');
    const words = [d.dest.label, d.model && !d.dest.label.includes(d.model) && d.model, d.effort, run?.writes && '쓰기', p === 'bad' && d.reason].filter(Boolean).join(' · ');
    if (meta._sig !== words + d.lane) { meta._sig = words + d.lane; meta.innerHTML = `${markSVG(destMark(d.dest), 11)}<span>${esc(words)}</span>`; }
    n.dataset.dest = d.dest.key;
    const cells = n.querySelector('.cells');
    cells.hidden = !swarm || !run.tasks.length;
    const isOpen = fold(n, d.id, p === 'run' || (p === 'bad' && !!swarm));
    if (swarm) {
      const total = run.total || run.tasks.length;
      sync(cells, run.tasks.map(t => ({ key: t.id, t })), () => el('i'), (c, { t }) => { c.className = phase(t.state); c.title = `${t.id}${t.label ? ' · ' + t.label : ''} · ${{ run: '진행 중', wait: '기록 전', done: '끝남', bad: t.reason || '실패' }[phase(t.state)]}`; });
      n.style.setProperty('--done', total ? (run.done + run.failed) / total : 0);
      put(n.querySelector('.t-count'), `${run.done}/${total}${run.failed ? ` · 실패 ${run.failed}` : ''}${run.tokens ? ` · ${compact(run.tokens)} 토큰` : ''}`);
    } else put(n.querySelector('.t-count'), '');
    const sub = n.querySelector('.t-sub'), own = n.querySelector(':scope > .t-steps');
    const weight = { run: 0, bad: 1, wait: 2, done: 3 };
    const tasks = swarm && isOpen ? [...run.tasks].sort((a, b) => weight[phase(a.state)] - weight[phase(b.state)]).slice(0, 6) : [];
    // Back in file order, so rows do not trade places when one of them ends.
    const inOrder = tasks.sort((a, b) => run.tasks.indexOf(a) - run.tasks.indexOf(b));
    sync(sub, inOrder.map(t => ({ key: t.id, t, run })), () => leaf('task'), taskRow);
    sub.hidden = !tasks.length;
    put(n.querySelector('.t-more'), swarm && isOpen && run.tasks.length > tasks.length ? `갈래 ${run.tasks.length - tasks.length}개 더` : '');
    steps(own, !swarm && isOpen && run?.tasks[0] ? run.tasks[0].steps : [], p === 'run');
  }
  function branchNode() {
    const n = leaf('branch');
    n.querySelector('.t-steps').insertAdjacentHTML('beforebegin', '<div class="t-meta"></div><div class="cells" hidden></div><span class="t-count"></span><ul class="t-sub" hidden></ul><span class="t-more"></span>');
    return n;
  }
  function groupNode() {
    return el('article', 'group', '<header><button type="button" class="g-title"><span class="g-mark"></span><span class="g-name"></span></button><span class="g-pill"><i></i><b></b></span></header><div class="g-now"><span class="g-dot"></span><span class="g-act"></span></div><div class="g-split"></div><ul class="branches"></ul><span class="g-more"></span>');
  }
  function tree(box, groups, now, stale) {
    sync(box, groups.map(g => ({ key: g.key, g })), groupNode, (n, { g }, i) => {
      n.style.setProperty('--i', i);
      const l = g.lead;
      const vendor = l?.vendor || 'unknown';
      const mark = n.querySelector('.g-mark');
      if (mark.dataset.v !== vendor) { mark.dataset.v = vendor; mark.innerHTML = markSVG(vendor, 14); }
      n.dataset.lead = l && !l.isOrigin ? l.id : l ? l.id : '';
      put(n.querySelector('.g-name'), l ? l.title : '요청 세션 미확인');
      const busy = !stale && l?.state === 'working';
      line(n.querySelector('.g-act'), !l ? '기록에 요청 세션이 없는 작업' : l.isOrigin ? '지금은 꺼진 세션' : stale ? '마지막 상태' : leadLine(l, now).text);
      n.classList.toggle('busy', busy);
      put(n.querySelector('.g-split'), g.items.length > 1 ? `${g.items.length}갈래로 나눔` : '한 갈래');
      const pill = n.querySelector('.g-pill');
      const running = stale ? 0 : g.running;
      pill.classList.toggle('on', running > 0);
      line(pill.querySelector('b'), running ? `${running} 진행` : g.running ? '확인 중단' : g.items.some(i => i.d.state === 'queued') ? '대기' : '끝남');
      const show = g.items.slice(0, 7);
      sync(n.querySelector('.branches'), show.map(it => ({ key: it.d.id, it })), branchNode, (b, { it }) => branch(b, it, now, stale));
      put(n.querySelector('.g-more'), g.items.length > show.length ? `${g.items.length - show.length}건 더 · 흐름에서 보기` : '');
    });
  }
  function onTree(e) {
    const head = e.target.closest('.t-head');
    if (head) {
      const n = head.parentElement, key = n.dataset.fold;
      const isOpen = n.classList.contains('open');
      if (isOpen) { opened.delete(key); shut.add(key); } else { shut.delete(key); opened.add(key); }
      if (opened.size > 200) opened = new Set([...opened].slice(-100));
      if (shut.size > 200) shut = new Set([...shut].slice(-100));
      if (last) paint(...last);
      return;
    }
    if (e.target.closest('.g-title')) { const id = e.target.closest('.group').dataset.lead; if (id) openLead(id); return; }
    const meta = e.target.closest('.t-meta');
    if (meta) open(meta.parentElement.dataset.dest);
  }
  $('#live').addEventListener('click', onTree);
  $('#inspect-fleet').addEventListener('click', onTree);

  let last = null;
  function paint(S, view) {
    last = [S, view];
    const { now, stale, selected, history } = view;
    const { rows, since, bucket } = laneRows(S, now);
    headline(S, rows, stale);
    hours(rows, since, bucket);
    plans(S, now);
    if (history) return;
    const only = selected.startsWith('dest:') ? selected.slice(5) : '';
    const fleetKeys = new Set((S.fleet?.runs || []).map(r => r.dest_key));
    const inspect = $('#inspect-fleet');
    inspect.hidden = !(only && fleetKeys.has(only));
    if (!inspect.hidden) tree(inspect, gather(S, now, only), now, stale);
    if (selected) return;
    routes(rows);
    const groups = gather(S, now, '');
    tree($('#live'), groups, now, stale);
    $('#live-empty').hidden = groups.length > 0;
    const n = groups.reduce((s, g) => s + g.running, 0);
    put($('#live-cap'), stale ? '갱신 중단' : n ? `${n}건 진행` : '쉬는 중');
  }
  return { paint, rest: () => { setFocus(''); tip.hidden = true; } };
};
})();
