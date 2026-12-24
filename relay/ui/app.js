/* Relay observes live work. Account controls apply to future dispatches only. */
(() => {
'use strict';
const $ = (s, r = document) => r.querySelector(s);

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
/* Start a looping animation at the phase it would have if it had begun at time 0. Every loop's
   steps are a multiple of 50 ms, so all of them change on the same frames (20 a second at most)
   instead of each adding frames of its own. */
function syncPhase(node, periodMs) { node.style.animationDelay = `-${Date.now() % periodMs}ms`; }
const short = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };
const rmq = matchMedia('(prefers-reduced-motion: reduce)');
let reduced = rmq.matches; rmq.addEventListener('change',e=>{reduced=e.matches || prefs.quiet; if (reduced) { finishRetractNow(); clearMorph(); }});

const STALE_MS = 45000;           // core heartbeat is 15 s; three missed means it stopped
// fold/pill were 360; the Pro count in the bar (2026-10-28) needs about 50 more, or the session
// counts beside it get cut off.
// fold/pill 410 → 480 (2026-11-11): room for the claude-worker chip with the same slack the session
// counts had before (measured: Claude, worker, OpenAI + Pro, Gemini each with their numbers).
// fold/pill/set are minimums since 2026-11-26: the window grows to what the bar shows (user 「지금
// 간격이 이렇다 설정다시해줘」 — five identical 「워커」 chips were squeezed into a fixed 480).
// map 1120 → 1360 (2026-12-23): the worker table and the parallel runs stand beside the map.
const WIDTH = { mini: 66, fold: 280, pill: 480, map: 1360, set: 780 };

/* ---------- settings: what the bar shows (kept in the window's own storage) ---------- */
const PREF_KEY = 'relay.prefs';
const PREF0 = { hide: [], spacing: 'normal', wname: 'name', theme: 'dark', opacity: 100, aliases: {}, compact: false, grid: false, quiet: false, list: false, look: 2 };
function loadPrefs() {
  try {
    const p = JSON.parse(store.get(PREF_KEY) || '{}');
    const op = Number(p.opacity);
    return {
      look: 2,
      aliases: p.aliases && typeof p.aliases === 'object' && !Array.isArray(p.aliases) ? p.aliases : {},
      compact: p.compact === true, grid: p.grid === true, quiet: p.quiet === true, list: p.list === true,
      hide: Array.isArray(p.hide) ? p.hide.filter(k => typeof k === 'string') : [],
      spacing: ['tight', 'normal', 'wide'].includes(p.spacing) ? p.spacing : PREF0.spacing,
      wname: ['name', 'tag'].includes(p.wname) ? p.wname : PREF0.wname,
      // The dark look became the default on 2026-12-23: settings saved before it with 「자동」 move over once.
      theme: ['auto', 'dark', 'light'].includes(p.theme) && !(p.theme === 'auto' && p.look !== 2) ? p.theme : PREF0.theme,
      opacity: Number.isFinite(op) ? clamp(Math.round(op / 5) * 5, 65, 100) : PREF0.opacity,
    };
  } catch { return { ...PREF0, hide: [] }; }
}
let prefs = loadPrefs();
const shown = key => !prefs.hide.includes(key);

/* ---------- time words ---------- */
const fmt = ms => { let s = Math.max(0, Math.floor(ms / 1000)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(r).padStart(2, '0'); };
const span = ms => { const m = Math.max(0, Math.round(ms / 60000)); if (m < 1) return '1분 안'; if (m < 60) return m + '분'; const h = Math.floor(m / 60), r = m % 60; if (h < 48) return r ? `${h}시간 ${r}분` : `${h}시간`; const d = Math.floor(h / 24), rh = h % 24; return rh ? `${d}일 ${rh}시간` : `${d}일`; };
const ago = (t, now) => { const m = Math.round((now - t) / 60000); return m < 1 ? '방금' : m < 60 ? `${m}분 전` : `${Math.floor(m / 60)}시간 전`; };

/* ---------- marks & icons (same shapes as the mockup) ---------- */
function markSVG(kind, size = 14, extra = '') {
  const o = `<svg ${extra} viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">`;
  switch (kind) {
    case 'claude': { let r = ''; for (let i = 0; i < 8; i++) { const a = i * Math.PI / 4 + Math.PI / 8; r += `<line x1="12" y1="12" x2="${(12 + Math.cos(a) * 9).toFixed(1)}" y2="${(12 + Math.sin(a) * 9).toFixed(1)}"/>`; } return o + `<g stroke="var(--claude)" stroke-width="3" stroke-linecap="round">${r}</g></svg>`; }
    case 'openai': return o + `<g fill="none" stroke="var(--openai)" stroke-width="2"><ellipse cx="12" cy="12" rx="9" ry="4.2"/><ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(120 12 12)"/></g></svg>`;
    case 'google': return o + `<path fill="var(--google)" d="M12 1.5c.6 5.6 4.9 9.9 10.5 10.5-5.6.6-9.9 4.9-10.5 10.5C11.4 16.9 7.1 12.6 1.5 12 7.1 11.4 11.4 7.1 12 1.5z"/></svg>`;
    case 'gweb': return o + `<path fill="none" stroke="var(--google)" stroke-width="2" stroke-linejoin="round" d="M12 3c.5 4.6 4.4 8.5 9 9-4.6.5-8.5 4.4-9 9-.5-4.6-4.4-8.5-9-9 4.6-.5 8.5-4.4 9-9z"/></svg>`;
    case 'ds': case 'deepseek': return o + `<g transform="translate(-.5 -.5)"><path fill="var(--deepseek)" d="M2.5 13c0-4 3.8-7 8.5-7 3.3 0 5.7 1.4 6.9 3.6L21.5 7l-.7 4.8 1.7 2.6-3.6-.3C17.6 17 14.8 19 11 19c-4.7 0-8.5-2.6-8.5-6z"/><circle cx="7.6" cy="11.6" r="1.3" fill="var(--panel)"/></g></svg>`;
    case 'ais': return o + '<path d="M11 2a11 11 0 0 0 10 10 11 11 0 0 0-10 10A11 11 0 0 0 1 12 11 11 0 0 0 11 2Z" fill="none" stroke="var(--ais)" stroke-width="2"/><path d="M19 1v6M16 4h6" stroke="var(--ais)" stroke-linecap="round" stroke-width="1.6"/></svg>';
    case 'cos': return o + `<rect x="3" y="5.5" width="18" height="13" rx="2.5" fill="none" stroke="var(--cos)" stroke-width="2"/><path d="M4 7.5l8 6 8-6" fill="none" stroke="var(--cos)" stroke-width="2" stroke-linejoin="round"/></svg>`;
    case 'api': return o + '<g fill="none" stroke="var(--api)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6l-5 6 5 6M16 6l5 6-5 6M13.5 4.5l-3 15"/></g></svg>';
    case 'vertex': return o + '<g fill="none" stroke="var(--google)" stroke-width="2" stroke-linejoin="round"><path d="M4 5l8 14 8-14"/><path d="M9.5 5l2.5 5 2.5-5"/></g></svg>';
    case 'dot': return o + '<g fill="var(--dot)"><circle cx="12" cy="12" r="4.6"/></g><circle cx="12" cy="12" r="9.2" fill="none" stroke="var(--dot)" stroke-width="1.7" stroke-dasharray="3 4"/></svg>';
    case 'past': return o + '<g fill="none" stroke="var(--muted)" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></g></svg>';
    case 'unknown': return o + `<g fill="none" stroke="var(--muted)" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.6 2.6 0 1 1 3.4 2.5c-.6.2-.9.7-.9 1.3v.7"/><circle cx="12" cy="17" r=".6" fill="var(--muted)"/></g></svg>`;
    default: return o + `<g fill="none" stroke="var(--muted)" stroke-width="2" stroke-linecap="round"><circle cx="6" cy="6" r="2.6"/><circle cx="18" cy="18" r="2.6"/><path d="M6 8.6v3.4a4 4 0 0 0 4 4h5.4"/></g></svg>`;
  }
}
const ICON = {
  read: '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/><circle cx="12" cy="14" r="2.5"/><path d="M14 16l2 2"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>',
  test: '<path d="M9 3h6"/><path d="M10 3v6l-5 9a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3"/><path d="M7.5 14h9"/>',
  think: '<circle cx="6" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="18" cy="12" r="1.4"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
  wait: '<path d="M12 4a6 6 0 0 1 6 6v4l2 3H4l2-3v-4a6 6 0 0 1 6-6z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  delegate: '<path d="M4 12h12"/><path d="M12 6l6 6-6 6"/><circle cx="20" cy="12" r="1.2"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
  bolt: '<path d="M13 3L5 13h6l-1 8 8-10h-6z"/>',
  idle: '<path d="M5 12h14"/>',
  hop: '<path d="M4 7h11a4 4 0 0 1 0 8H8"/><path d="M11 12l-3 3 3 3"/>',
};
const icon = (k, s = 14, cls = 'ic') => `<svg class="${cls}" viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k] || ICON.think}</svg>`;

/* ---------- vocabulary ---------- */
const LANES = {
  subagent: { label: '하위 에이전트', mk: 'sub', color: 'sub' },
  claude_worker: { label: 'Claude 워커', mk: 'claude', color: 'claude' },
  codex_worker: { label: 'Codex 워커', mk: 'openai', color: 'openai' },
  cos_web_gpt: { label: 'COS 웹 GPT', mk: 'cos', color: 'cos' },
  ais: { label: 'AI Studio', mk: 'ais', color: 'ais' },
  antigravity: { label: '안티그래비티', mk: 'google', color: 'google' },
  web_gemini: { label: '웹 제미나이', mk: 'gweb', color: 'google' },
  deepseek_worker: { label: '딥시크', mk: 'deepseek', color: 'deepseek' },
  openai_api: { label: 'OpenAI API', mk: 'api', color: 'api' },
  dot_worker: { label: '개인 닷', mk: 'dot', color: 'dot' },
  vertex: { label: '버텍스', mk: 'vertex', color: 'google' },
  other: { label: '기타', mk: 'sub', color: 'muted' },
};

const VENDOR = { claude: { name: 'Claude', sub: '' }, openai: { name: 'OpenAI', sub: 'Codex' }, google: { name: 'Gemini', sub: '안티그래비티·웹' } };
const destMark = d => d.lane === 'ais' ? 'ais' : d.lane === 'cos_web_gpt' ? 'cos' : d.lane === 'web_gemini' ? 'gweb' : ({ deepseek_worker: 'deepseek', openai_api: 'api', dot_worker: 'dot', vertex: 'vertex' })[d.lane] || d.vendor || 'sub';
const origins = window.createOrigins({store,lanes:LANES});
let observed;
function linkDisplay(job,id) {
  if (id && !S.leads.some(l=>l.id===id)) return;
  origins.assign(job,id);
  S=origins.project(observed);
  const d=S.dispatches.find(d=>d.id===job.id);
  if (d && selection.startsWith('lead:')) {
    selectItem('lead:'+d.from_lead);
    const node=[...document.querySelectorAll('#canvas .lead')].find(n=>n.dataset.key===selection);
    node?.scrollIntoView({block:'nearest'});
  } else render();
  say(id?'표시할 세션을 연결했습니다.':'직접 연결을 해제했습니다.');
}
// A claude-worker session runs on its own Claude account; Antigravity desktop sessions are tagged
// distinctly so they read clearly beside Claude and Codex leads.
const leadTag = l => l.account ? `클로드 워커(${l.account})` : l.vendor === 'google' ? '안티그래비티' : '';
const leadMeta = l => {
  const tag = leadTag(l);
  const model = l.model && !(l.vendor === 'google' && l.model === 'Antigravity') ? l.model : '';
  return [tag, model].filter(Boolean).join(' · ');
};

function stopWords(stop, now) {
  if (!stop) return '멈춤';
  switch (stop.kind) {
    case 'quota': return stop.resets_at ? `한도 소진 · ${span(stop.resets_at - now)} 뒤 풀림` : '한도 소진';
    case 'vanished': return '끝 기록 없이 종료됨';
    case 'silent': return `기록이 ${span(now - stop.since)}째 없음`;
    case 'error': return stop.detail ? `오류로 멈춤 · ${short(stop.detail, 18)}` : '오류로 멈춤';
    default: return '멈춤';
  }
}
function leadLine(l, now) {
  if (l.state === 'working') return l.activity ? { kind: l.activity.kind, text: l.activity.label, since: l.activity.started_at } : { kind: 'think', text: '일하는 중', since: l.updated_at };
  if (l.state === 'needs_input') return { kind: 'wait', text: (l.activity && l.activity.label) || '응답 필요', since: l.updated_at };
  if (l.state === 'stopped') return { kind: l.stop && l.stop.kind === 'quota' ? 'bolt' : 'stop', text: stopWords(l.stop, now), since: l.updated_at };
  return { kind: 'idle', text: '쉬는 중', since: l.updated_at };
}
/* Clock start for a lead row: the core's start of this stretch of work when it sends one, else
   the first time this row saw the state (older cores, the unknown-sender row). */
function sinceOf(l, line, held, now) {
  if (l.state === 'working' && l.busy_since) return Math.min(l.busy_since, now);
  if (held.state === l.state && held.since) return held.since;
  return l.state === 'working' ? Math.min(line.since || now, now) : (l.updated_at || now);
}
function chipState(d, now) {
  switch (d.state) {
    case 'running': return { cls: 'run', html: `<span class="ct">${fmt(now - d.started_at)}</span>` };
    // Handed off, waiting in the worker queue: not running, so no clock and no motion.
    case 'queued': return { cls: 'queue', html: `${icon('wait', 13)}<span>대기</span>` };
    case 'done': return { cls: 'done', html: `${icon('check', 13, 'ic draw')}<span>완료 ${fmt((d.ended_at || now) - d.started_at)}</span>` };
    case 'quota_stopped': return { cls: 'fail', html: `${icon('bolt', 13)}<span>${esc(short(d.reason || '한도·잔액 부족', 16))}</span>` };
    case 'truncated': case 'busy': case 'denied': case 'timeout':
      return { cls:'fail', html:esc(flow.stateName(d,false)) };
    case 'lost': return { cls: 'lost', html: `${icon('x', 13)}<span>끊김</span>` };
    default: return { cls: 'fail', html: `${icon('x', 13)}<span>실패</span>` };
  }
}

/* ---------- state intake ---------- */
let S = null, lastMono = 0, lastSeq = 0, demo = false;
const tauri = window.__TAURI__;
const card = $('#card');
/* Motion runs for as long as the thing is working (user 2026-11-27 「모션 계속 돌아가게」, replacing
   the 2026-10-25 rule that stopped it 15 s after opening; that rule was for the old laptop's CPU).
   A working session, a running hand-off and its destination pulse keep moving; idle, queued,
   finished and stopped ones hold still, and a silent core stops everything (`.card.stale`).
   In the folded bar only the small 「일하는 세션」 mark turns (renderCounts, also since 2026-11-27).
   Turn a node's motion class (.burst) on or off; starting it realigns it to the shared 50 ms beat,
   so all loops change on the same frames. */
function setMoving(node, on, anim, period) {
  if (node.classList.contains('burst') === on) return;
  node.classList.toggle('burst', on);
  if (on && anim) syncPhase(anim, period);
}
let requestId = 0, readingState = false, statePending = false, retryTimer = 0, restoreTimer = 0;
function suspendReads() {
  requestId++;
  readingState = statePending = false;
  clearTimeout(retryTimer);
  clearTimeout(restoreTimer); retryTimer = 0;
  observed = S = null;
}
async function readLatest(attempt = 0) {
  if (!tauri || card.dataset.mode === 'mini' || retractState?.to === 'mini') return;
  if (retryTimer && !attempt) return;
  if (readingState) { statePending = true; return; }
  clearTimeout(retryTimer);
  retryTimer = 0;
  const id = ++requestId;
  readingState = true;
  let timer;
  try {
    const state = await Promise.race([
      tauri.core.invoke('latest_state'),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('latest_state timeout')), 2500); })
    ]);
    if (id !== requestId) return;
    if (state) receive(state);
    if (!S) throw new Error('Waiting for first state');
  } catch (error) {
    if (id !== requestId) return;
    statePending = false;
    if (attempt < 2) retryTimer = setTimeout(() => readLatest(attempt + 1), 200 * (attempt + 1));
    else console.warn('Relay state update failed', error);
    if (!S) {
      card.dataset.waiting = attempt < 2 ? '연결 중…' : '상태 다시 읽기';
      document.getElementById('handle').dataset.status = card.dataset.waiting;
      fit();
    }
  } finally {
    clearTimeout(timer);
    if (id === requestId) {
      readingState = false;
      if (statePending) { statePending = false; readLatest(); }
    }
  }
}
function receive(state) {
  if (!state || typeof state !== 'object') return;
  // VSM #32: reject older out-of-order state frames (e.g. slow latest_state arriving after a push).
  if (typeof state.seq === 'number' && state.seq > 0) {
    if (state.seq < lastSeq) return;
    lastSeq = state.seq;
  }
  clearTimeout(restoreTimer);
  delete card.dataset.waiting;
  if (stale()) flow.pause();
  observed = channels.attach(state,Date.now()); S = origins.project(observed); lastMono = performance.now();
  if (demo && !wcache) { loadWorkers(true); return; }
  const wait = holdUntil - performance.now();
  if (wait <= 0 || card.dataset.mode === 'mini' || pendingMorph) { render(); if (!warmed) (window.requestIdleCallback || setTimeout)(warm, { timeout: 700 }); return; }
  clearTimeout(heldRender);
  heldRender = setTimeout(render, wait);
}
/* Drawing new numbers takes a few frames' time; done in the middle of a move it shows as a hitch. */
let holdUntil = 0, heldRender = 0;
function hold(ms) { if (!reduced) holdUntil = Math.max(holdUntil, performance.now() + ms); }

/* ---------- header mini rings ---------- */
const C1 = 2 * Math.PI * 5.5;
function worst(acc) { const ws = (acc.windows || []).filter(w => !(w.reset_text || '').startsWith('초기화 지남')); return ws.length ? ws.reduce((a, b) => (b.reached || b.used_percent > a.used_percent ? b : a)) : null; }
const lv = v => v >= 85 ? 'bad' : v >= 70 ? 'warn' : 'ok';
// Rebuilt only when what it shows changes: replacing the same markup every second still repaints.
const CIN = 2 * Math.PI * 2.8;
const pct = w => w.reached ? 100 : w.used_percent;
const pctText = w => w.reached ? '소진' : Math.round(w.used_percent) + '%';
// The 5-hour and the weekly limit side by side: outer ring 5시간, inner ring 주간 (the fuller of
// 주간 and model-only weekly limits such as 주간 · Fable or 주간 · Argon). Anything else falls back to
// the worst one. For Gemini the rings are Antigravity's (user 2026-10-28 「안트그래비티가 메인이야」):
// web Gemini's 「웹 5시간」「웹 주간」 never start with 5시간/주간, and a worker's 「막힘 · …」 counts as 주간.
// A worker window past its reset stays in as 0%: only the worker spends that account, so nothing was
// used since (the core sets it to 0 with 「초기화 지남」), and 0% is the remaining amount to show.
function pair(acc, keepPassed) {
  const ws = (acc.windows || []).filter(w => keepPassed || !(w.reset_text || '').startsWith('초기화 지남'));
  const fuller = list => list.length ? list.reduce((a, b) => (pct(b) > pct(a) ? b : a)) : null;
  const five = fuller(ws.filter(w => w.label.startsWith('5시간'))), week = fuller(ws.filter(w => w.label.startsWith('주간') || w.label.startsWith('막힘')));
  return five || week ? [five, week] : [worst(acc), null];
}
// Web GPT-6 Pro chats this week, right after the OpenAI ring (user 2026-10-28: 「Pro 횟수를 접힌
// 막대에도 보이게」). A count, not a ring: n/cap reads at a glance.
function proChip(p) {
  if (!p) return '';
  // The cap follows the Codex plan (user 2026-10-29); a plan with no known number shows the count alone.
  const l = p.cap == null ? 'ok' : p.used >= p.cap ? 'bad' : lv(p.used / p.cap * 100);
  const n = p.cap == null ? `${p.used}` : `${p.used}/${p.cap}`;
  const plan = p.plan ? `${p.plan} · ` : '';
  const capWord = p.cap == null ? ' · 이 요금제 주간 한도 숫자 미확인' : '';
  return `<span class="mpro ${l}" title="${esc(`웹 GPT-6 Pro ${plan}${n}번${capWord} · ${span(p.resets_at - Date.now())} 뒤 초기화`)}">Pro<b>${n}</b></span>`;
}
const arc = (w, r, c, sw) => w ?`<circle cx="7" cy="7" r="${r}" fill="none" stroke="var(--${lv(pct(w))})" stroke-width="${sw}" stroke-linecap="round" transform="rotate(-90 7 7)" stroke-dasharray="${(pct(w) / 100 * c).toFixed(1)} ${c.toFixed(1)}"/>` : '';
// One account's ring. `worker` is a claude-worker account: its own ring right after the main Claude
// login's, marked 「워커」 (user 2026-11-11 「relay에 클로드-워커 주간이나 이런남은게 잘안보인다」 — it
// used to be on the map only).
function miniRing(a, name, worker) {
  const [w1, w2] = pair(a, worker), shown = [w1, w2].filter(Boolean);
  const top = shown.length ? Math.max(...shown.map(pct)) : null;
  // The tooltip names every window, web Gemini's too, not only the two in the rings.
  const all = (a.windows || []).filter(w => worker || !(w.reset_text || '').startsWith('초기화 지남'));
  const when = w => w.resets_at ? ` (${span(w.resets_at - Date.now())} 뒤 초기화)` : w.reset_text ? ` (${w.reset_text})` : '';
  const words = all.length ? all.map(w => `${w.label} ${pctText(w)}${worker ? when(w) : ''}`).join(' · ') : (a.note || '숫자 없음');
  const title = esc(`${name} · ${words}${worker && all.length && a.note ? ` · ${a.note}` : ''}`);
  const nums = shown.length ? shown.map(w => `<b class="${lv(pct(w))}">${pctText(w)}</b>`).join('<i>·</i>') : '<b>–</b>';
  // The worker is a chip like 「Pro」: its 「워커」 tag in Claude's color and the two numbers, no ring —
  // a ring and mark as well would not fit the bar (measured 2026-11-11: +87px against +70px of width).
  // Named by the account since 2026-11-26 (five identical 「워커」 chips could not be told apart);
  // the settings switch brings the plain tag back.
  if (worker) return `<button type="button" data-worker="${esc(a.account_key)}" class="mring worker${top == null ? ' none' : ' ' + lv(top)}" title="${title}"><em class="mtag">${esc(prefs.wname === 'tag' ? '워커' : profile(a.account_key))}</em>${nums}</button>`;
  const rings = w1 && w2
    ? `<circle cx="7" cy="7" r="6" fill="none" stroke="var(--line)" stroke-width="1.6"/>${arc(w1, 6, C1 * 6 / 5.5, 1.6)}<circle cx="7" cy="7" r="2.8" fill="none" stroke="var(--line)" stroke-width="1.6"/>${arc(w2, 2.8, CIN, 1.6)}`
    : `<circle cx="7" cy="7" r="5.5" fill="none" stroke="var(--line)" stroke-width="2"/>${arc(w1 || w2, 5.5, C1, 2)}`;
  return `<span class="mring${top == null ? ' none' : ' ' + lv(top)}" title="${title}"><svg viewBox="0 0 14 14" width="14" height="14">${rings}</svg>${markSVG(a.vendor, 11)}${nums}</span>`;
}
const isWeb = w => w.label.startsWith('웹');
// Web Gemini beside Antigravity (user 2026-11-26 「웹도 반영해주고」): its own numbers, read only
// when the web lane is used, so the age is in the tooltip.
function webChip(g, now) {
  const ws = (g.windows || []).filter(isWeb);
  const acct = S.gemini && S.gemini.web ? ` · ${S.gemini.web}` : '';
  if (!ws.length) {
    const why = S.gemini && S.gemini.web_switched_at ? '구글 계정이 바뀌어 다음에 쓸 때 새 값' : '아직 읽은 값 없음';
    return `<span class="mchip none" title="${esc(`웹 제미나이${acct} · ${why} · 쓸 때만 갱신`)}">웹<b>–</b></span>`;
  }
  const five = ws.find(w => w.label === '웹 5시간'), week = ws.find(w => w.label === '웹 주간'), stop = ws.find(w => w.label === '웹 한도');
  const two = stop ? [stop] : [five, week].filter(Boolean);
  const at = Math.max(0, ...ws.map(w => w.observed_at || 0));
  const top = Math.max(...two.map(pct));
  const words = ws.map(w => `${w.label.replace(/^웹\s*/, '')} ${pctText(w)}${w.resets_at ? ` (${span(w.resets_at - now)} 뒤 초기화)` : w.reset_text ? ` (${w.reset_text})` : ''}`).join(' · ');
  return `<span class="mchip ${lv(top)}" title="${esc(`웹 제미나이${acct} · ${words}${at ? ` · ${ago(at, now)} 읽은 값` : ''} · 쓸 때만 갱신`)}">웹${two.map(w => `<b class="${lv(pct(w))}">${pctText(w)}</b>`).join('<i>·</i>')}</span>`;
}
// AI Studio keeps a daily limit per model and shows no number for it anywhere: the chip counts what
// was sent in the last 24 hours and colours the last answer (소진 · 바쁨), never a made-up percent.
const AIS_WORD = { running: '도는 중', ok: '답 받음', exhausted: '한도 소진', busy: '모델 바쁨(503)', failed: '답 못 받음' };
/* The bar, in groups: Claude (main login, then each worker account), OpenAI (+ Pro), Gemini
   (Antigravity → AIS → web, the order the Gemini skill tries them). Each item can be hidden in
   settings; a group with nothing left disappears with its divider. */
function renderMini() {
  const box = $('#mini'), now = Date.now();
  const acc = v => S.accounts.find(a => a.vendor === v);
  const c = acc('claude'), o = acc('openai'), g = acc('google');
  const claude = [], openai = [], gemini = [];
  if (c && shown('claude')) claude.push(miniRing(c, VENDOR.claude.name, false));
  for (const w of S.worker_accounts || []) if (shown('cw:' + w.account_key) && (!wcache || wcache.accounts.some(a=>a.name===w.account_key))) claude.push(miniRing(w, `클로드 워커 ${w.account_key}`, true));
  if (o && shown('openai')) openai.push(miniRing(o, VENDOR.openai.name, false));
  if (shown('pro')) openai.push(proChip(S.pro));
  if (shown('cos')) openai.push(channels.chip('cos',S,stale()));
  const direct = shown('ds') ? [channels.chip('ds',S,stale())] : [];
  if (g && shown('agy')) {
    const who = S.gemini && S.gemini.agy_signed_out ? ' · 로그아웃 상태' : S.gemini && S.gemini.agy ? ` · ${S.gemini.agy}` : '';
    gemini.push(miniRing({ ...g, windows: (g.windows || []).filter(w => !isWeb(w)) }, `안티그래비티${who}`, false));
  }
  if (shown('ais')) gemini.push(channels.chip('ais',S,stale()));
  if (g && shown('web')) gemini.push(webChip(g, now));
  const html = [claude, openai, gemini, direct].map(x => x.filter(Boolean).join('')).filter(Boolean).map(h => `<span class="mgrp">${h}</span>`).join('<i class="msep" aria-hidden="true"></i>');
  if (box._html !== html) { box._html = html; box.innerHTML = html; edgeFade(); }
}

const miniBar=$('#mini');
function edgeFade() {
  miniBar.classList.toggle('more-left',miniBar.scrollLeft>1);
  miniBar.classList.toggle('more-right',miniBar.scrollLeft+miniBar.clientWidth<miniBar.scrollWidth-1);
}
miniBar.addEventListener('wheel',e=>{
  if (e.ctrlKey || Math.abs(e.deltaX)>=Math.abs(e.deltaY) || miniBar.scrollWidth<=miniBar.clientWidth) return;
  e.preventDefault();
  miniBar.scrollLeft+=e.deltaY*(e.deltaMode===1 ? 14 : 1);
},{passive:false});
miniBar.addEventListener('scroll',edgeFade,{passive:true});
new ResizeObserver(edgeFade).observe(miniBar);

/* ---------- bar counts: working · waiting · stopped ---------- */
function renderCounts() {
  const n = { working: 0, needs_input: 0, stopped: 0 };
  for (const l of S.leads) if (l.state in n) n[l.state]++;
  const run = S.dispatches.filter(d => d.state === 'running').length;
  const box = $('#counts'), parts = [];
  // The working mark turns while any session works (user 2026-11-27 「계속 돌겠금」; it was still
  // until then because the bar sits on screen all day). A silent core or reduced motion stops it (CSS).
  if (n.working) parts.push(`<span class="run" title="일하는 세션 ${n.working}개"><svg class="spin" viewBox="0 0 24 24" width="11" height="11" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-dasharray="40 60" transform="rotate(-90 12 12)"/></svg>${n.working}</span>`);
  if (run) parts.push(`<span title="맡긴 일 ${run}건 도는 중">${icon('delegate', 11)}${run}</span>`);
  if (n.needs_input) parts.push(`<span class="wait" title="응답 필요 ${n.needs_input}개">${icon('wait', 11)}${n.needs_input}</span>`);
  if (n.stopped) parts.push(`<span class="stop" title="멈춘 세션 ${n.stopped}개">${icon('stop', 11)}${n.stopped}</span>`);
  // Only the folded bar needs the summary; opened, the list itself says it.
  const html = card.dataset.mode !== 'fold' || !shown('counts') ? '' : parts.join('') || '<span>쉬는 중</span>';
  // A rebuilt mark starts on the shared 50 ms beat, like the list and map loops.
  if (box._html !== html) { box._html = html; box.innerHTML = html; const sp = $('.spin', box); if (sp) syncPhase(sp, 1200); }
}

/* ---------- quota strip ---------- */
const qcells = {};
function renderQuota(now) {
  const root = $('#quota');
  // claude-worker accounts get cells of their own after the three vendors: a worker account's
  // numbers never share a cell with the main Claude login's.
  const cells = [...S.accounts.map(a => [a.vendor, a, false]), ...(S.worker_accounts || []).filter(a=>!wcache || wcache.accounts.some(w=>w.name===a.account_key)).map(a => ['cw:' + a.account_key, a, true])];
  for (const [key, a, worker] of cells) {
    let c = qcells[key];
    if (!c) {
      const v = worker ? { name: '클로드 워커', sub: a.account_key } : VENDOR[a.vendor];
      const node = el('div', 'qcell' + (worker ? ' worker' : ''));
      const refBtn = worker ? '' : `<button type="button" class="qref" data-vendor="${esc(a.vendor)}" title="${esc(v.name)} 사용량 지금 다시 확인" aria-label="${esc(v.name)} 새로고침">↻</button>`;
      node.innerHTML = `<div class="qhead"><span class="qmk">${markSVG(a.vendor, 15)}</span><span class="qname"></span><span class="qacct"></span>${refBtn}</div><div class="qrows"></div><div class="qsrc"></div><div class="qflash"></div>`;
      $('.qname', node).innerHTML = `${esc(v.name)}${v.sub ? `<em>${esc(v.sub)}</em>` : ''}`;
      if (worker) workerButton(node,key);
      if (!worker) {
        const rb = $('.qref', node);
        if (rb) rb.addEventListener('click', () => {
          if (!tauri) return;
          call('refresh_usage', { vendor: a.vendor }).then(() => {
            const cell = qcells[key];
            if (!cell) return;
            cell.flash.textContent = '다시 확인 중';
            cell.node.classList.add('switched');
            clearTimeout(cell.to);
            cell.to = setTimeout(() => cell.node.classList.remove('switched'), 2200);
          }).catch(() => {});
        });
      }
      root.append(node);
      c = qcells[key] = { node, acct: $('.qacct', node), rows: $('.qrows', node), src: $('.qsrc', node), flash: $('.qflash', node), sig: '', seen: undefined };
    }
    // Gemini has no account to tell apart, and a worker's name already says which one: the
    // label would only repeat the name.
    c.acct.hidden = a.vendor === 'google' || worker || !a.account_label;
    c.acct.textContent = a.account_label || '';
    c.acct.title = a.account_label || '';
    // Web GPT-6 Pro chats are counted, not read as a percentage: they sit under OpenAI as n/cap.
    const pro = a.vendor === 'openai' && !worker ? S.pro : null;
    const google = a.vendor === 'google' && !worker;
    const sig = JSON.stringify(a.windows) + a.source + JSON.stringify(pro) + (google ? JSON.stringify([S.gemini, S.ais]) : '');
    // Web Gemini rows and AI Studio carry their own read time: the age is part of what they say.
    const minute = google || a.windows.some(w => w.observed_at) ? Math.floor(now / 60000) : 0;
    if (sig + minute !== c.sig) {
      c.sig = sig + minute; c.rows.textContent = '';
      const row = (w, web) => {
        const v = w.reached ? 100 : w.used_percent, l = w.reached ? 'bad' : lv(v);
        let reset = w.resets_at ? `${span(w.resets_at - now)} 뒤 초기화` : w.reset_text ? (w.reset_text.startsWith('초기화') || !/\d/.test(w.reset_text) ? w.reset_text : `초기화 ${w.reset_text}`) : '';
        if (web) reset = reset.replace(' · 쓸 때 갱신', '');
        else if (w.observed_at) reset = [reset, `${ago(w.observed_at, now)} 값`].filter(Boolean).join(' · ');
        const name = web ? w.label.replace(/^웹\s*/, '') : w.label;
        const r = el('div', 'qrow ' + l, `<span class="qk"></span><span class="qbar"><i style="width:${v.toFixed(1)}%"></i></span><span class="qv">${w.reached ? '소진' : Math.round(v) + '%'}</span>${reset ? `<span class="qr"></span>` : ''}`);
        $('.qk', r).textContent = name; $('.qk', r).title = w.label;
        if (reset) $('.qr', r).textContent = reset;
        return r;
      };
      const sub = (name, extra) => { const s = el('div', 'qsub'); s.textContent = name; if (extra) { const e = el('em'); e.textContent = extra; s.append(e); } return s; };
      if (google) {
        // Gemini in the order the Gemini skill tries it (Antigravity → AI Studio → web), each under
        // the Google account it belongs to: the CLI's and the lane Chrome's can differ.
        const g = S.gemini || {};
        const agyWs = a.windows.filter(w => !isWeb(w)), webWs = a.windows.filter(isWeb);
        c.rows.append(sub('안티그래비티', g.agy_signed_out ? '로그아웃 상태' : g.agy || ''));
        for (const w of agyWs) c.rows.append(row(w, false));
        if (!agyWs.length) c.rows.append(el('div', 'qempty', a.source === 'checking' || (a.note || '').includes('확인 중') ? '확인 중…' : '표시할 숫자 없음'));
        const ais = S.ais;
        c.rows.append(sub('AI 스튜디오', `24시간 보낸 횟수 · 하루 한도 숫자 없음${ais && ais.running ? ' · 도는 중' : ''}`));
        if (ais && ais.models && ais.models.length) {
          for (const m of ais.models) {
            const l = m.state === 'exhausted' ? 'bad' : m.state === 'busy' ? 'warn' : 'ok';
            const r = el('div', 'qrow ais ' + l, '<span class="qk"></span><span class="qtext"></span><span class="qv"></span>');
            $('.qk', r).textContent = m.label; $('.qk', r).title = m.model;
            $('.qtext', r).textContent = `${AIS_WORD[m.state] || m.state} · ${ago(m.last_at, now)}${m.refused_24h ? ` · 거절 ${m.refused_24h}번` : ''}`;
            $('.qtext', r).title = m.last_outcome ? `마지막 결과: ${m.last_outcome}` : '';
            $('.qv', r).textContent = `${m.sent_24h}번`;
            c.rows.append(r);
          }
        } else c.rows.append(el('div', 'qempty', '24시간 안에 쓴 기록 없음'));
        const webAt = Math.max(0, ...webWs.map(w => w.observed_at || 0));
        c.rows.append(sub('웹 제미나이', [g.web, '쓸 때만 갱신', webAt ? `${ago(webAt, now)} 값` : ''].filter(Boolean).join(' · ')));
        for (const w of webWs) c.rows.append(row(w, true));
        if (!webWs.length) c.rows.append(el('div', 'qempty', g.web_switched_at ? '구글 계정이 바뀌어 다음에 쓸 때 새 값' : '아직 읽은 값 없음'));
      } else {
        for (const w of a.windows) c.rows.append(row(w, false));
        if (!a.windows.length) c.rows.append(el('div', 'qempty', a.source === 'checking' ? '확인 중…' : '표시할 숫자 없음'));
      }
      if (pro) {
        const open = pro.cap == null;
        const v = open ? 0 : clamp(pro.used / pro.cap * 100, 0, 100), l = open ? 'ok' : pro.used >= pro.cap ? 'bad' : lv(v);
        const r = el('div', 'qrow ' + l, `<span class="qk">웹 Pro</span><span class="qbar"><i style="width:${v.toFixed(1)}%"></i></span><span class="qv">${open ? pro.used + '회' : pro.used + '/' + pro.cap}</span><span class="qr"></span>`);
        $('.qr', r).textContent = [pro.plan, open ? '한도 숫자 미확인' : '', `${span(pro.resets_at - now)} 뒤 초기화`].filter(Boolean).join(' · ');
        const d = new Date(pro.since);
        r.title = `로컬·원격(oldlap) COS로 실제로 나간 GPT-6 Pro 요청 ${pro.used}번 · ${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 초기화 기준`;
        c.rows.append(r);
      }
    }
    const srcWord = { live: `${ago(a.observed_at, now)} 확인`, cached: `지난 값 · ${ago(a.observed_at, now)}`, checking: '', unavailable: '' }[a.source] || '';
    const line = [a.note, srcWord].filter(Boolean).join(' · ');
    if (c.src.textContent !== line) c.src.textContent = line;
    c.node.classList.toggle('stale-src', a.source === 'cached');
    if (a.switched_at !== c.seen) {
      if (c.seen !== undefined && a.switched_at) {
        c.flash.textContent = a.note && a.note.includes('바뀜') ? '계정 바뀜' : '다시 확인 중';
        c.node.classList.add('switched'); clearTimeout(c.to); c.to = setTimeout(() => c.node.classList.remove('switched'), 2600);
      }
      c.seen = a.switched_at;
    }
  }
  // An account gone from the state loses its cell too (user 2026-11-27 「설정에서 워커 목록
  // 지웠는데 반영이 안 됨」: the map kept a cell for every worker account removed while it ran).
  const live = new Set(cells.map(([k]) => k));
  for (const k of Object.keys(qcells)) {
    if (live.has(k)) continue;
    clearTimeout(qcells[k].to);
    qcells[k].node.remove();
    delete qcells[k];
  }
}

/* ---------- A: pills ---------- */
const pillEls = new Map();
function groupDispatches() {
  const by = new Map();
  for (const d of S.dispatches) {
    const k = d.from_lead;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(d);
  }
  return by;
}
/* Calm list: a session that was busy keeps its seat for STICKY_MS after it goes quiet, and
   seats keep the order sessions first appeared in. Sessions flip busy↔idle every turn; without
   this the list reorders and the window height jumps every second.
   Every working, waiting or stopped session gets a seat — no cap (user 2026-10-25: with 10+
   sessions only 4 showed, the rest were wrongly summed up as "쉬는 중"). A long list scrolls. */
const STICKY_MS = 10 * 60000;
const seats = new Map(); // id → { order, lastActive }
let seatSeq = 0;
function shownLeads(by) {
  const now = Date.now(), alive = new Set(S.leads.map(l => l.id));
  for (const l of S.leads) {
    if (l.state === 'idle' && !by.has(l.id)) continue;
    const s = seats.get(l.id);
    if (s) s.lastActive = now; else seats.set(l.id, { order: ++seatSeq, lastActive: now });
  }
  for (const [id, s] of seats) if (!alive.has(id) || now - s.lastActive > STICKY_MS) seats.delete(id);
  const seated = S.leads.filter(l => seats.has(l.id)).sort((a, b) => seats.get(a.id).order - seats.get(b.id).order);
  return { list: seated.concat(S.sourceRows), hidden: S.leads.length - seated.length };
}
/* The activity line changes at most this often, so a burst of tool calls reads as one line. */
const LINE_HOLD_MS = 4000;
function rollTo(st, line, first) {
  const n = el('span', 'ln' + (first ? '' : ' in'), `${icon(line.kind, 14)}<span class="tx">${esc(short(line.text, 30))}</span>`);
  const old = st.roll.querySelector('.ln:not(.out)');
  st.roll.append(n);
  if (old) { old.classList.add('out'); setTimeout(() => old.remove(), 450); }
  const apply = () => { n.classList.remove('in'); st.act.style.width = n.offsetWidth + 'px'; };
  if (first && firstLines) { firstLines.push([st, n]); return; }
  if (first || reduced) { st.act.style.transition = 'none'; apply(); requestAnimationFrame(() => { st.act.style.transition = ''; }); } else requestAnimationFrame(apply);
}
let firstLines = null;
function settleFirstLines() {
  const lines = firstLines; firstLines = null;
  for (const [st, n] of lines) { st.act.style.transition = 'none'; n.classList.remove('in'); }
  const widths = lines.map(([, n]) => n.offsetWidth);
  lines.forEach(([st], i) => { st.act.style.width = widths[i] + 'px'; });
  if (lines.length) requestAnimationFrame(() => { for (const [st] of lines) st.act.style.transition = ''; });
}
function renderPills(now) {
  firstLines = [];
  const by = groupDispatches();
  const { list, hidden } = shownLeads(by);
  const root = $('#leads'), keep = new Set();
  list.forEach((l, i) => {
    keep.add(l.id);
    let st = pillEls.get(l.id);
    if (!st) {
      const w = el('div', 'lead');
      w.innerHTML = `<div class="lhead"><b></b><span></span></div>
        <button class="pill" type="button" title="작업 흐름 열기">
          <span class="ring"><svg viewBox="0 0 24 24" width="24" height="24"><circle class="trk" cx="12" cy="12" r="10"/><circle class="arc" cx="12" cy="12" r="10"/></svg><span class="mk">${markSVG(l.vendor, 12)}</span></span>
          <span class="act"><span class="roll"></span></span>
          <span class="time"></span>
        </button>
        <div class="thread"></div>`;
      st = { w, b: $('.lhead b', w), m: $('.lhead span', w), pill: $('.pill', w), act: $('.act', w), roll: $('.roll', w), time: $('.time', w), thread: $('.thread', w), key: '', chips: new Map() };
      syncPhase($('.ring > svg', w), 1500);
      st.pill.addEventListener('click', () => setMode('map', l.id));
      pillEls.set(l.id, st);
    }
    if (root.children[i] !== st.w) root.insertBefore(st.w, root.children[i] || null);
    st.w.style.setProperty('--i', String(i));
    st.b.textContent = l.title; st.b.title = l.cwd || l.title;
    st.m.textContent = leadMeta(l);
    st.w.classList.toggle('worker', !!l.account);
    st.w.classList.toggle('agy', l.vendor === 'google');
    const line = l.isOrigin ? { kind: 'delegate', text: `맡긴 일 ${by.get(l.id).length}건`, since: now } : leadLine(l, now);
    const key = l.state + '|' + line.kind + '|' + line.text;
    if (st.key !== key) {
      const wait = st.key ? LINE_HOLD_MS - (now - (st.rolledAt || 0)) : 0;
      const stateChanged = !st.key || st.key.split('|')[0] !== l.state;
      if (wait <= 0 || stateChanged) { rollTo(st, line, !st.key); st.key = key; st.rolledAt = now; clearTimeout(st.hold); }
      else if (!st.hold) st.hold = setTimeout(() => { st.hold = 0; render(); }, wait);
    }
    // The clock counts from when this session started its current stretch of work, not from
    // each tool call, so it does not snap back to 0:00 every few seconds. The core says when that
    // stretch began (`busy_since`); remembering it here went wrong when the list was folded while
    // the state changed, and counted from an earlier turn (2026-11-14 「몇 시간째 일하는 중」).
    st.since = sinceOf(l, line, st, now);
    st.state = l.state;
    const cls = 'lead is-' + (l.isOrigin ? 'unknown' : l.state);
    if (!st.w.classList.contains(cls.split(' ')[1])) { const keep = st.w.classList.contains('burst'); st.w.className = cls + (keep ? ' burst' : '') + (l.account ? ' worker' : '') + (l.vendor === 'google' ? ' agy' : ''); }
    setMoving(st.w, l.state === 'working', $('.ring > svg', st.w), 1500);
    st.time.hidden = l.state === 'idle' || l.state === 'stopped' || l.isOrigin;
    renderThread(st, (by.get(l.id) || []), now);
  });
  for (const [id, st] of pillEls) if (!keep.has(id)) { st.w.remove(); pillEls.delete(id); }
  settleFirstLines();
  $('#more').hidden = hidden <= 0;
  $('#more').textContent = hidden > 0 ? `그 외 세션 ${hidden}개는 쉬는 중` : '';
  $('#empty').hidden = list.length > 0;
}
function renderThread(st, ds, now) {
  // The pill stays small: running work and what ended in the last 3 minutes, two at most.
  const live = d => d.state === 'running' ? 0 : d.state === 'queued' ? 1 : 2;
  const recent = ds.filter(d => live(d) < 2 || now - (d.ended_at || now) < 180000);
  const sorted = recent.sort((a, b) => live(a) - live(b) || b.started_at - a.started_at);
  const show = sorted.slice(0, 2), keep = new Set();
  show.forEach((d, i) => {
    keep.add(d.id);
    let c = st.chips.get(d.id);
    if (!c) {
      const lane = LANES[d.lane] || LANES.other;
      const n = el('button', 'chip');
      n.type = 'button';
      n.addEventListener('click',()=>showTarget(c.d.dest.key));
      n.style.setProperty('--lc', `var(--${lane.color})`);
      n.innerHTML = `<i class="pkt"></i><span class="cmk">${markSVG(destMark(d.dest), 16)}</span><span class="cbody"><span class="cline"><b></b><span class="cto"></span></span><span class="ctask"></span></span><span class="cstate"></span>`;
      c = { n, b: $('b', n), to: $('.cto', n), task: $('.ctask', n), cs: $('.cstate', n), stateKey: '' };
      syncPhase($('.pkt', n), 1500);
      st.chips.set(d.id, c);
    }
    if (st.thread.children[i] !== c.n) st.thread.insertBefore(c.n, st.thread.children[i] || null);
    c.b.textContent = d.model || (LANES[d.lane] || LANES.other).label;
    // DeepSeek moves to the next account when a balance runs low (user 2026-10-29): say where it came from.
    const from = d.rerouted_from ? d.rerouted_from.replace(/^ds:/, '').replace(/^./, m => m.toUpperCase()).replace(/(\D)(\d+)$/, '$1 $2') : '';
    c.to.textContent = '→ ' + d.dest.label + (from ? ` (${from} 잔액 부족 → 넘김)` : '');
    c.to.title = c.to.textContent;
    const task = [d.task, d.effort].filter(Boolean).join(' · ');
    // Lost/failed show the reason under the task; a quota stop already says it on the right.
    c.task.textContent = d.reason && (d.state === 'lost' || d.state === 'failed') ? `${task}${task ? ' · ' : ''}${d.reason}` : task;
    c.task.title = [c.task.textContent, d.from_hint && `보낸 곳: ${d.from_hint}`].filter(Boolean).join('\n');
    const cs = chipState(d, now);
    // VSM #30: include reason and ended_at so late updates to terminal chip labels always re-render.
    const csKey = d.state + '|' + (d.reason || '') + '|' + (d.ended_at || 0);
    if (c.stateKey !== csKey) { c.n.className = 'chip ' + cs.cls; c.cs.innerHTML = cs.html; c.stateKey = csKey; }
    setMoving(c.n, d.state === 'running', $('.pkt', c.n), 1500);
    c.d = d;
  });
  for (const [id, c] of st.chips) if (!keep.has(id)) { c.n.remove(); st.chips.delete(id); }
  if (ds.length > show.length) {
    let more = st.thread.querySelector('.cmore');
    if (!more) { more = el('button', 'cmore'); more.addEventListener('click',()=>st.pill.click()); st.thread.append(more); }
    more.textContent = `+ ${ds.length - show.length}건 더 · 작업 흐름에서 보기`;
  } else st.thread.querySelector('.cmore')?.remove();
}

/* Work flow and local inspector. The same account controls also appear in Settings. */
let selection = '', flowFilter = 'all', controlSignature = '', historySignature = '';
const profile = name => prefs.aliases?.['cw:'+name] || name;
const ordered = () => [...(wcache?.accounts || [])].sort((a,b) => a.dispatch_rank - b.dispatch_rank);
const nextAfter = name => ordered().find(a => !a.excluded && a.name !== name)?.name;
const dispatchVersion = () => ordered().map(a => (a.excluded ? '-' : '+') + a.name);
const channels = window.createChannelView({root:$('#channel-view'),esc,mark:markSVG,showTarget,formatTime:fmt,origins,linkDisplay});
const flow = window.createRelayFlow({
  root: $('#mapmode'), esc, markSVG, destMark, lanes: LANES, leadLine, leadMeta,
  age: (time,now) => fmt(now - time), select: key => selectItem(selection === key ? '' : key),
  // A swarm sends as many lights down its link as it has tasks moving.
  load: d => { const r = S.fleet?.runs?.find(r => r.id === d.id); return Math.max(1, r ? r.tasks.filter(t => t.state === 'running').length : 1); }
});
const deck = window.createDeck({ root: $('#mapmode'), esc, markSVG, icon, lanes: LANES, destMark, fmt, leadLine, profile: name => profile(name),
  pair, pct, pctText, span, lv, isReduced: () => reduced, focusLane: key => flow.focusLane(key), open: key => showTarget(key), openLead: id => selectItem('lead:' + id),
  pickLane: key => { const tab = { deepseek_worker: 'ds', cos_web_gpt: 'cos', ais: 'ais', openai_api: 'api', dot_worker: 'api', vertex: 'api' }[key];
    if (tab) openView(tab); else if (flow.hasLane(key)) selectItem('lane:' + key); } });
function selectItem(key) {
  const prev = selection;
  selection = key;
  // Another picture is simply there: dimming it first, however short, reads as a blink.
  hold(180);
  wconfirm = null; bconfirm = null;
  controlSignature = historySignature = '';
  $('#flow-msg').hidden = true;
  $('#inspector').scrollTop = 0;
  if (card.dataset.mode !== 'map') setMode('map');
  else render();
  if (!key && prev) flow.focus(prev);
}
function showTarget(key) {
  flowFilter = 'all';
  selectItem('dest:'+key);
  const node = [...document.querySelectorAll('#canvas .dest')].find(b => b.dataset.key === selection);
  node?.scrollIntoView({block:'nearest'});
}
function openView(id) {
  flowFilter=id;
  $('.mapwrap').scrollTop=0;
  if (channels.isChannel(id)) {
    $('#quota').hidden=true;
    $('#show-usage').setAttribute('aria-expanded','false');
  }
  selectItem('');
}
function positionSwitch() {
  const chosen = $('.flow-views [aria-pressed="true"]');
  if (!chosen || !chosen.offsetWidth) return;
  const tab = $('.view-indicator');
  tab.style.width = chosen.offsetWidth+'px';
  tab.style.transform = 'translateX('+chosen.offsetLeft+'px)';
}
new ResizeObserver(positionSwitch).observe($('.flow-views'));
function renderFlow(now) {
  const by = groupDispatches(), {list} = shownLeads(by);
  const accounts = (wcache ? ordered() : (S.worker_accounts || []).map(a=>({name:a.account_key}))).map(a => ({
    ...a, alias:profile(a.name), summary:workerWords(a.name)
  }));
  for (const button of document.querySelectorAll('[data-filter]')) button.setAttribute('aria-pressed',String(button.dataset.filter === flowFilter));
  positionSwitch();
  const historyOpen=channels.isChannel(flowFilter);
  $('#channel-view').hidden=!historyOpen;
  $('.flow-body').hidden=historyOpen;
  deck.paint(S, { now, stale: stale(), selected: selection, history: historyOpen });
  $('.flow-toolbar h1').textContent=historyOpen?'작업 기록':'작업 흐름';
  if (!$('#quota').hidden) renderQuota(now);
  if (historyOpen) {
    flow.pause();
    $('#inspector').hidden=true;
    channels.paint(flowFilter,S,stale(),now);
    return;
  }
  flow.render({list,dispatches:S.dispatches,accounts,meters:S.meters || [],selected:selection,filter:flowFilter,stale:stale(),compact:prefs.compact,now});
  const panel = $('#inspector');
  panel.hidden = !selection;
  $('#rail').hidden = !!selection;
  if (!selection) return;
  const cut = selection.indexOf(':'), type = selection.slice(0,cut), id = selection.slice(cut+1);
  const lead = type === 'lead' ? list.find(l=>l.id===id) : null;
  const jobs = type === 'lead' ? (by.get(id) || []) : S.dispatches.filter(d=>type === 'lane' ? d.lane===id : d.dest.key===id);
  const name = type === 'dest' && id.startsWith('cw:') ? id.slice(3) : lead?.account || null;
  const accountKey = name ? 'cw:'+name : id;
  const account = name && accounts.find(a=>a.name===name);
  const title = lead?.title || (type==='lane' && LANES[id]?.label) || (account && profile(name)) || jobs[0]?.dest.label;
  $('#subject').textContent = title || '더 이상 표시되지 않는 항목';
  const controls = $('#inspect-controls');
  const channel = jobs[0]?.lane==='cos_web_gpt' ? 'cos' : jobs[0]?.lane==='ais' ? 'ais' : '';
  const editable = jobs.filter(d=>d.origin.manual || d.origin.unlinked);
  const pick = editable.length ? [editable.map(d=>[d.id,d.origin]),S.leads.map(l=>[l.id,l.title])] : null;
  const sig = JSON.stringify([selection,account,wbusy,wconfirm,dispatchVersion(),prefs.hide,!!wcache,channel,pick]);
  if (sig !== controlSignature) {
    controlSignature = sig;
    const editing = controls.querySelector('.alias');
    const same = controls.dataset.selection===selection;
    const pending = same && editing && document.activeElement===editing ? {value:editing.value,start:editing.selectionStart,end:editing.selectionEnd} : null;
    const expanded = same && controls.querySelector('details')?.open;
    controls.dataset.selection = selection;
    controls.replaceChildren();
    if (account && wcache) {
      controls.append(workerRow(account));
      const options = el('div','profile-controls');
      const toggle = btn(shown(accountKey) ? '막대에서 숨기기' : '막대에 표시','visibility');
      toggle.addEventListener('click',() => {
        prefs.hide = shown(accountKey) ? [...prefs.hide,accountKey] : prefs.hide.filter(k=>k!==accountKey);
        savePrefs();
      });
      const alias = el('input','alias');
      alias.placeholder = '표시 이름'; alias.maxLength = 28; alias.value = prefs.aliases[accountKey] || '';
      alias.setAttribute('aria-label','워커 표시 이름');
      const save = btn('저장','alias');
      const commit = () => {
        const value = alias.value.trim();
        if (value) prefs.aliases[accountKey] = value; else delete prefs.aliases[accountKey];
        savePrefs(); say('이 기기의 표시 이름을 저장했습니다.');
      };
      save.addEventListener('click',commit);
      alias.addEventListener('keydown',e=>{if(e.key==='Enter' && !e.isComposing) commit();});
      options.append(alias,save,toggle); controls.append(options);
      if (pending) { alias.value=pending.value; alias.focus({preventScroll:true}); alias.setSelectionRange(pending.start,pending.end); }
      const tools=controls.querySelector('details'); if (expanded && tools) tools.open=true;
    } else if (channel && type!=='lead') {
      const jump=btn(channel.toUpperCase()+' 작업 기록 열기 ↗','open-channel');
      jump.addEventListener('click',()=>openView(channel));
      controls.append(jump);
    } else if (name) {
      controls.append(el('div','qempty',wcache ? '등록 해제된 워커의 작업 기록입니다.' : '계정 설정을 불러오는 중입니다.'));
    }
    origins.controls(controls,editable,S.leads,linkDisplay);
  }
  const entries = [
    ...(lead?.steps || []).map(step => ({at:step.at, title:step.label, note:''})),
    ...jobs.map(d=>({at:d.ended_at || d.started_at, target:type==='dest' ? '' : d.dest.key, title:d.task || d.model || d.dest.label,
      note:[flow.stateName(d,stale()),type==='lead' ? d.dest.label : d.origin.title, d.origin.manual?'직접 연결':'', d.reason].filter(Boolean).join(' · ')}))
  ].sort((a,b)=>b.at-a.at);
  const meta = lead && [leadMeta(lead), lead.cwd, lead.isOrigin && !lead.unlinked && lead.id.slice(5)].filter(Boolean).join(' · ');
  const key = JSON.stringify([entries,meta]);
  if (historySignature === key) return;
  historySignature = key;
  $('#history').innerHTML = (meta ? `<p>${esc(meta)}</p>` : '') + '<h2>최근 활동</h2>' +
    (entries.map(e=>`<article><time>${e.at ? new Date(e.at).toTimeString().slice(0,8) : '—'}</time><div>${e.target ? '<button class="history-link" data-jump="'+esc(e.target)+'">'+esc(e.title)+' ↗</button>' : esc(e.title)}<small>${esc(e.note)}</small></div></article>`).join('') || '<p>기록된 활동이 없습니다.</p>');
}
$('#history').addEventListener('click',e=>{
  const jump = e.target.closest('[data-jump]'); if(jump) showTarget(jump.dataset.jump);
});
$('#close-info').addEventListener('click',()=>selectItem(''));
$('#brand').addEventListener('click',()=>setMode(card.dataset.mode==='map'?'fold':'map'));
$('.flow-views').addEventListener('click',e=>{
  const b = e.target.closest('[data-filter]'); if (!b) return;
  openView(b.dataset.filter);
});
let quotaAnim = null;
$('#show-usage').addEventListener('click',()=>{
  const quota=$('#quota');
  if (quotaAnim) { quotaAnim.cancel(); quotaAnim = null; }
  if (quota.hidden) {
    // It drops over the map instead of pushing it down: nothing else on screen moves.
    const hero = $('.hero');
    quota.style.top = hero.offsetTop + hero.offsetHeight + 4 + 'px';
    quota.hidden = false;
    $('#show-usage').setAttribute('aria-expanded','true');
    hold(200);
    render();
    return;
  }
  $('#show-usage').setAttribute('aria-expanded','false');
  if (reduced || typeof quota.animate !== 'function') {
    quota.hidden = true;
    render();
    return;
  }
  quotaAnim = quota.animate([
    { opacity: 1, transform: 'none' },
    { opacity: 0, transform: 'translateY(-6px)' }
  ], { id: 'quota-close', duration: 110, easing: 'ease-out', fill: 'forwards' });
  const done = () => {
    if (!quotaAnim) return;
    const anim = quotaAnim; quotaAnim = null;
    quota.hidden = true;
    anim.cancel();
    render();
  };
  quotaAnim.onfinish = done;
});
for (const prop of ['compact','quiet','list','grid']) {
  $('#flow-'+prop).addEventListener('change',e=>{prefs[prop]=e.target.checked; savePrefs();});
}
function workerButton(node,key) {
  node.dataset.target = key;
  node.tabIndex = 0;
  node.setAttribute('role','button');
  node.addEventListener('click',()=>showTarget(key));
  node.addEventListener('keydown',e=>{
    if (e.key==='Enter' || e.key===' ') {e.preventDefault();showTarget(key);}
  });
}
$('#mini').addEventListener('click',e=>{
  const route=e.target.closest('[data-channel]');
  if (route) {openView(route.dataset.channel);return;}
  const button = e.target.closest('[data-worker]');
  if (button) showTarget('cw:'+button.dataset.worker);
});

/* ---------- clocks, staleness ---------- */
// VSM #26: monotonic performance.now() so OS clock jumps cannot falsely trigger stale mode.
const stale = () => !demo && lastMono > 0 && performance.now() - lastMono > STALE_MS;
function tickClock() {
  const now = Date.now();
  const mode = card.dataset.mode;
  const st = stale();
  if (card.classList.contains('stale') !== st) {
    card.classList.toggle('stale',st);
    if(S && mode!=='mini') renderMini();
  }
  const pb = $('#problems');
  const msg = st ? `Relay 코어 신호가 ${span(performance.now() - lastMono)}째 없어요 · 표시가 멈췄을 수 있어요` : (S && S.problems && S.problems.length ? S.problems.join(' · ') : '');
  if (pb.hidden !== !msg) pb.hidden = !msg;
  if (msg && pb.textContent !== msg) pb.textContent = msg;
  if (!S) return;
  if (mode === 'pill') {
    for (const st2 of pillEls.values()) {
      // P3-01: update running child chip timers even when the parent lead's timer is hidden.
      if (!st2.time.hidden) {
        const t = fmt(now - st2.since); if (st2.time.textContent !== t) st2.time.textContent = t;
      }
      for (const c of st2.chips.values()) if (c.d && c.d.state === 'running') { const ct = c.cs.querySelector('.ct'); if (ct) ct.textContent = fmt(now - c.d.started_at); }
    }
  } else if (mode === 'map') {
    for (const clock of document.querySelectorAll('#canvas [data-since],#channel-view [data-since],#rail [data-since],#inspect-fleet [data-since]')) {
      const time = fmt(now-Number(clock.dataset.since)); if (clock.textContent!==time) clock.textContent=time;
    }
    if (st !== tickClock.wasStale) { tickClock.wasStale = st; renderFlow(now); }
  }
}
setInterval(() => { if (!document.hidden && card.dataset.mode !== 'mini') tickClock(); }, 1000);

/* ---------- render & window size ---------- */
function render() {
  if (!S || card.dataset.mode === 'mini') { fit(); return; }
  const mode = card.dataset.mode;
  const now = Date.now();
  renderMini();
  renderCounts();
  if (mode === 'map') { renderFlow(now); }
  else if (mode === 'pill') renderPills(now);
  else if (mode === 'set') renderSettings();
  tickClock();
  fit();
}

/* ---------- S: settings ---------- */
const SPACING = { tight: 6, normal: 10, wide: 15 };
let setTab = 'workers';
let setSettingsSig = '';
let wcache = null, wbusy = false, wconfirm = null, bconfirm = null;
let hostSettings = { alert: { muted: false, on_needs_input: true, on_quota: false, on_fail: false }, hotkey_enabled: true, hotkey: 'Ctrl+Alt+R', autostart: false };
let proCfg = null, proDirty = false;

function applyPrefs() {
  card.style.setProperty('--mgap', SPACING[prefs.spacing] + 'px');
  card.dataset.spacing = prefs.spacing;
  card.classList.toggle('quiet',prefs.quiet);
  reduced=rmq.matches || prefs.quiet;
  if (reduced) { finishRetractNow(); clearMorph(); }
  card.classList.toggle('no-grid',prefs.grid);
  for (const prop of ['compact','quiet','list','grid']) $('#flow-'+prop).checked=!!prefs[prop];
  if (prefs.theme === 'dark' || prefs.theme === 'light') document.documentElement.dataset.theme = prefs.theme;
  else delete document.documentElement.dataset.theme;
  card.style.setProperty('--card-opacity', (clamp(prefs.opacity, 65, 100) / 100).toFixed(2));
  $('#mini')._html = null; $('#counts')._html = null;
  setSettingsSig = '';
  render();
}
function savePrefs() { store.set(PREF_KEY, JSON.stringify(prefs)); applyPrefs(); }
function applyGearMute() {
  const muted = !!(hostSettings && hostSettings.alert && hostSettings.alert.muted);
  const g = $('#gear');
  g.classList.toggle('muted-bell', muted);
  if (card.dataset.mode !== 'set') g.title = muted ? '설정 (알림 음소거됨)' : '설정';
}
function positionSeg(group, selector) {
  if (!group) return;
  const ind = group.querySelector('.seg-indicator');
  const chosen = group.querySelector(selector);
  if (!ind || !chosen || !chosen.offsetWidth) return;
  group.classList.add('has-ind');
  ind.style.width = chosen.offsetWidth + 'px';
  ind.style.transform = `translateX(${chosen.offsetLeft}px)`;
  ind.classList.add('ready');
}
function positionAllSegments() {
  positionSeg($('#stabs'), 'button[aria-selected="true"]');
  for (const id of ['spacing', 'wname', 'theme']) positionSeg($(`#${id}`), 'button[aria-checked="true"]');
}
const segRo = new ResizeObserver(positionAllSegments);
for (const id of ['stabs', 'spacing', 'wname', 'theme']) { const g = $(`#${id}`); if (g) segRo.observe(g); }
function setSettingsTab(tab) {
  setTab = tab;
  for (const b of $('#stabs').querySelectorAll('button[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  for (const p of document.querySelectorAll('#setmode .spane')) p.hidden = p.dataset.pane !== tab;
  positionAllSegments();
  fit();
}
/* Everything the bar can show, in bar order. Worker accounts come from the state and from
   claude-worker's own account list (a just-added account has no numbers yet). */
function barItems() {
  const items = [{ k: 'claude', label: 'Claude 본 계정' }];
  const names = wcache ? ordered().map(a=>a.name) : (S?.worker_accounts || []).map(a=>a.account_key);
  for (const n of names) items.push({ k: 'cw:' + n, label: `워커 · ${n}`, worker: true });
  items.push({ k: 'openai', label: 'OpenAI(코덱스)' }, { k: 'pro', label: '웹 Pro 횟수' }, { k: 'cos', label: '웹 ChatGPT(COS)' }, { k: 'agy', label: '안티그래비티' }, { k: 'ais', label: 'AI 스튜디오(AIS)' }, { k: 'web', label: '웹 제미나이' }, { k: 'ds', label: '딥시크' }, { k: 'counts', label: '일하는 세션 개수' });
  return items;
}
function workerUsageSig() {
  return (S && S.worker_accounts || []).map(a => a.account_key + ':' + (a.windows || []).map(w => w.label + pct(w)).join(',')).join('|');
}
function renderSettings() {
  const items = barItems();
  // VSM #11: include live worker usage & Pro state so numbers update while Settings stays open.
  const proLive = S && S.pro ? `${S.pro.used}/${S.pro.cap ?? '-'}:${S.pro.plan || ''}:${S.pro.resets_at}` : '';
  const sig = JSON.stringify([items.map(i => i.k), prefs, wcache, wbusy, wconfirm, bconfirm, hostSettings, proCfg, proLive, workerUsageSig()]);
  if (sig === setSettingsSig) return;
  setSettingsSig = sig;

  const list = $('#showlist');
  list.textContent = '';
  for (const it of items) {
    const lab = el('label', 'scheck' + (it.worker ? ' worker' : ''));
    const cb = el('input'); cb.type = 'checkbox'; cb.dataset.k = it.k; cb.checked = shown(it.k);
    const tx = el('span'); tx.textContent = it.label;
    lab.append(cb, tx); list.append(lab);
  }
  for (const [id, v] of [['spacing', prefs.spacing], ['wname', prefs.wname], ['theme', prefs.theme]]) {
    for (const b of $(`#${id}`).querySelectorAll('button[data-v]')) b.setAttribute('aria-checked', String(b.dataset.v === v));
  }
  positionAllSegments();
  const op = clamp(prefs.opacity, 65, 100);
  $('#opacity').value = String(op);
  $('#opacity-val').textContent = op + '%';

  renderWorkers();
  renderUsageSettings();
  renderWindowSettings();
}

const MAX_RUN_CHOICES = Array.from({length:64},(_,i)=>i+1);
const usageOf = name => (S && S.worker_accounts || []).find(a => a.account_key === name);
function workerWords(name) {
  const a = usageOf(name);
  if (!a || !a.windows.length) return '사용량 기록 없음';
  return a.windows.map(w => `${w.label} ${pctText(w)}`).join(' · ');
}
function formatBackupName(f) {
  const m = f.match(/(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : f;
}
function renderWorkers() {
  const box = $('#wlist');
  box.textContent = '';
  if (!wcache) {
    box.append(el('div', 'qempty', tauri ? '계정 목록을 읽는 중…' : '미리보기에서는 계정 목록을 읽지 않아요'));
    $('#wbackups').hidden = true;
    return;
  }
  if (!wcache.accounts.length) {
    box.append(el('div', 'qempty', '등록된 클로드 워커 계정이 없어요 · 아래에서 새로 추가할 수 있어요'));
  }
  for (const a of ordered()) box.append(workerRow(a));
  renderBackupList(box);
}
function workerRow(a) {
    const r = el('div', 'wrow');
    r.dataset.n = a.name;
    const top = el('div', 'wtop');
    const nm = el('span', 'wn'); nm.textContent = a.name;
    const tags = el('span', 'wt');
    tags.textContent = [a.excluded ? '배정 제외' : (a.dispatch_rank+'순위'),a.is_default?'다음 배정':'',a.status_unknown?'상태 미확인':a.logging_in ? '로그인 중' : (a.busy ? '사용 중' : ''), a.folder_exists ? '' : '로그인 전'].filter(Boolean).join(' · ');
    const us = el('span', 'wu'); us.textContent = workerWords(a.name); us.title = us.textContent;
    top.append(nm, tags, us);
    r.append(top);

    const acts = el('div', 'wacts');
    if (wconfirm && wconfirm.name === a.name) {
      const q = el('span', 'wq');
      if (wconfirm.kind === 'reset') {
        q.textContent = '인증 폴더를 휴지통으로 보내고 바로 새로 로그인할까요?';
        acts.append(q, btn('초기화', 'reset-yes', 'danger'), btn('취소', 'cancel'));
      } else {
        const next = nextAfter(a.name);
        q.textContent = a.name+' 등록을 해제하고 이 PC의 로그인 폴더와 관련 기록을 휴지통으로 보냅니다. '+(next ? '이후 기본 계정은 '+next+'입니다.' : '새 작업을 받을 계정이 남지 않습니다.');
        acts.append(q, btn('지우기', 'del-yes', 'danger'), btn('취소', 'cancel'));
      }
      r.classList.add('confirm');
    } else {
      const maxLab = el('label', 'wmax');
      maxLab.title = '이 계정에서 동시에 돌릴 수 있는 최대 워커 수';
      maxLab.textContent = '동시';
      const sel = el('select', 'wsel');
      sel.dataset.act = 'max';
      sel.ariaLabel = `${a.name} 동시 실행 상한`;
      const cur = Number(a.max_running) || 3;
      const opts = MAX_RUN_CHOICES.includes(cur) ? MAX_RUN_CHOICES : [...MAX_RUN_CHOICES, cur].sort((x, y) => x - y);
      for (const n of opts) {
        const o = document.createElement('option');
        o.value = String(n); o.textContent = String(n);
        if (n === cur) o.selected = true;
        sel.append(o);
      }
      sel.disabled = wbusy;
      maxLab.append(sel);
      acts.append(maxLab);

      const moveUp = btn('↑','up'), moveDown = btn('↓','down');
      moveUp.title = moveUp.ariaLabel = a.name+' 배정 순위 올리기';
      moveDown.title = moveDown.ariaLabel = a.name+' 배정 순위 내리기';
      moveUp.disabled = a.dispatch_rank <= 1;
      moveDown.disabled = a.dispatch_rank >= wcache.accounts.length;
      const toggle = btn(a.excluded ? '배정 재개' : '배정 제외',a.excluded?'include':'exclude',a.excluded?'primary':'');
      toggle.title = a.excluded ? '새 작업을 다시 받습니다' : '진행 중인 작업은 유지하고 신규 지정과 자동 배정을 막습니다';
      acts.append(moveUp,moveDown,toggle);
      if (!a.is_default && !a.excluded) {
        const def = btn('1순위로', 'set-default', 'primary');
        def.title = '--account 없이 부를 때 쓸 기본 워커 계정으로 지정해요';
        acts.append(def);
      }
      const logBtn = btn('로그인', 'login');
      if (a.logging_in) { logBtn.disabled = true; logBtn.title = '이미 로그인 창이 열려 있어요'; }
      const tools = el('details','account-tools');
      const options = el('div','account-buttons');
      tools.append(el('summary','','계정 관리'),options);
      options.append(logBtn, btn('로그인 확인', 'status'));

      const rst = btn('로그인 초기화', 'reset');
      rst.title = '인증 폴더를 휴지통으로 비우고 새 구글 계정으로 로그인해요';
      if (a.busy || a.logging_in) { rst.disabled = true; rst.title = a.logging_in ? '열린 로그인 창을 닫은 뒤 초기화할 수 있어요' : '이 계정으로 도는 일이 끝난 뒤에 초기화할 수 있어요'; }
      options.append(rst);

      const fgt = btn('한도 기록 비우기', 'forget');
      fgt.title = '저장된 한도 캐시(limits.json)를 휴지통으로 비워요';
      options.append(fgt);

      // Default and last accounts are now removable (claude-worker-rs supports default_account + empty list).
      const del = btn('삭제', 'del', 'danger');
      if (a.busy || a.logging_in) {
        del.disabled = true;
        del.title = a.logging_in ? '열린 로그인 창을 닫은 뒤에 지울 수 있어요' : '이 계정으로 도는 일이 끝난 뒤에 지울 수 있어요';
      }
      acts.append(del);
      r.append(tools);
      if (a.busy || a.logging_in) r.append(el('small','guard', a.status_unknown ? '상태를 확인할 수 없어 삭제할 수 없습니다.' : '사용 중입니다. 작업과 로그인이 끝나면 삭제할 수 있습니다.'));
    }

    r.insertBefore(acts,r.querySelector('.account-tools'));
    if(wbusy) for (const b of r.querySelectorAll('button,select')) b.disabled=true;
    return r;
}
function renderBackupList(box) {
  const inp = $('#wname-in');
  inp.placeholder = wcache.suggest ? `새 계정 이름 (비우면 ${wcache.suggest})` : '새 계정 이름';
  for (const b of box.querySelectorAll('button')) b.disabled = b.disabled || wbusy;
  $('#wadd-btn').disabled = wbusy;

  // Config backups list (P1-06: backend returns `{ name, size, mtime_ms }` objects).
  const backups = Array.isArray(wcache.backups) ? wcache.backups : [];
  const bkWrap = $('#wbackups'), bkList = $('#blist');
  bkWrap.hidden = backups.length === 0;
  $('#wbackups-sum').textContent = `설정 백업 복원 (${backups.length}개)`;
  bkList.textContent = '';
  for (const item of backups) {
    const fname = typeof item === 'string' ? item : (item && typeof item.name === 'string' ? item.name : '');
    if (!fname) continue;
    const row = el('div', 'brow');
    row.dataset.f = fname;
    const nm = el('span', 'bname');
    nm.textContent = formatBackupName(fname);
    nm.title = item && item.size ? `${fname} (${item.size} B)` : fname;
    row.append(nm);
    if (bconfirm === fname) {
      row.append(btn('복원 확인', 'restore-yes', 'danger'), btn('취소', 'restore-no'));
    } else {
      row.append(btn('복원', 'restore'));
    }
    bkList.append(row);
  }
  for (const b of bkList.querySelectorAll('button')) b.disabled = b.disabled || wbusy;
}

function effectiveProCap() {
  if (S && S.pro && S.pro.cap != null) return S.pro.cap;
  return proCfg ? proCfg.cap : 50;
}
function renderUsageSettings() {
  const meta = $('#pro-meta');
  if (S && S.pro) {
    const plan = S.pro.plan ? `${S.pro.plan} · ` : '';
    const capTxt = S.pro.cap == null ? `${S.pro.used}회` : `${S.pro.used}/${S.pro.cap}회`;
    meta.textContent = `${plan}${capTxt} · ${span(S.pro.resets_at - Date.now())} 뒤 초기화`;
  } else {
    meta.textContent = proCfg ? 'pro-window.json 연결됨' : '설정 파일 없음(저장하면 새로 만들어요)';
  }
  if (!proDirty) {
    $('#pro-cap').value = String(effectiveProCap());
    $('#pro-days').value = String(proCfg ? Number(proCfg.period_days.toFixed(2)) : 7);
  }
  const al = (hostSettings && hostSettings.alert) || { muted: false, on_needs_input: true, on_quota: false, on_fail: false };
  $('#al-muted').checked = !!al.muted;
  $('#al-input').checked = !!al.on_needs_input;
  $('#al-quota').checked = !!al.on_quota;
  $('#al-fail').checked = !!al.on_fail;
  $('#al-rules').classList.toggle('dimmed', !!al.muted);
  applyGearMute();
}
function renderWindowSettings() {
  $('#autostart').checked = !!(hostSettings && hostSettings.autostart);
  $('#hk-en').checked = !!(hostSettings && hostSettings.hotkey_enabled);
  const sel = $('#hk-key');
  const cur = (hostSettings && hostSettings.hotkey) || 'Ctrl+Alt+R';
  if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
  sel.disabled = !$('#hk-en').checked;
}

function btn(text, act, kind) { const b = el('button', 'sbtn' + (kind ? ' ' + kind : '')); b.type = 'button'; b.dataset.act = act; b.textContent = text; return b; }
function say(text, bad) { const m = $(card.dataset.mode==='map' ? '#flow-msg' : '#wmsg'); m.hidden = !text; m.textContent = text || ''; m.classList.toggle('bad', !!bad); fit(); }
async function call(cmd, args) {
  if (!tauri) throw new Error('미리보기에서는 계정 설정을 변경하지 않습니다.');
  return await tauri.core.invoke(cmd, args || {});
}
let wloadGen = 0, lastWorkersRaw = '', proEditGen = 0;
let workerRead = 0;
async function loadWorkers(quiet) {
  if (!tauri) {
    if (S && !wcache) wcache = {accounts:(S.worker_accounts || []).map((a,i)=>({name:a.account_key,dispatch_rank:i+1,excluded:false,busy:S.dispatches.some(d=>d.dest.key==='cw:'+a.account_key && d.state==='running'),folder_exists:true,is_default:i===0,max_running:10})),backups:[]};
    setSettingsSig = ''; render(); return;
  }
  if (quiet && workerRead) return;
  const gen = ++wloadGen;
  workerRead = gen;
  try {
    const raw = await call('workers_list');
    // P2-09: discard stale out-of-order responses.
    if (gen !== wloadGen) return;
    // P3-02: skip redundant re-render on 5s quiet poll if nothing changed (preserves keyboard focus).
    if (quiet && raw === lastWorkersRaw) return;
    lastWorkersRaw = raw;
    wcache = JSON.parse(raw);
  } catch (e) {
    if (gen !== wloadGen) return;
    lastWorkersRaw = ''; wcache = null; say('계정 상태 확인 실패 · '+String(e), true);
  } finally { if (workerRead === gen) workerRead = 0; }
  setSettingsSig = ''; render();
}
async function loadHostAndPro(quiet) {
  if (!tauri) return;
  const editSnap = proEditGen;
  try { const nextHost = await call('host_settings_get'); if (nextHost) hostSettings = nextHost; applyGearMute(); }
  catch (e) { if (!quiet) say(String(e), true); }
  try {
    const nextPro = await call('pro_config_get');
    proCfg = nextPro;
    // P2-08: never overwrite user edits made while pro_config_get was in flight.
    if (editSnap === proEditGen && !proDirty) proDirty = false;
  } catch { proCfg = null; }
  setSettingsSig = ''; render();
}
async function act(fn, reloadAll) {
  if (wbusy) return;
  wbusy = true;
  try {
    setSettingsSig = ''; render();
    try { const res = await fn(); if (res) say(res); } catch (e) { say(String(e && e.message || e), true); }
    wconfirm = null; bconfirm = null; lastWorkersRaw = '';
    await loadWorkers(true);
    if (reloadAll) await loadHostAndPro(true);
  } finally {
    wbusy = false; setSettingsSig = ''; render();
  }
}

$('#stabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-tab]'); if (!b) return;
  setSettingsTab(b.dataset.tab);
});
$('#showlist').addEventListener('change', e => {
  const k = e.target.dataset && e.target.dataset.k; if (!k) return;
  prefs.hide = prefs.hide.filter(x => x !== k);
  if (!e.target.checked) prefs.hide.push(k);
  savePrefs();
});
for (const id of ['spacing', 'wname', 'theme']) $(`#${id}`).addEventListener('click', e => {
  const v = e.target.closest('button') && e.target.closest('button').dataset.v; if (!v) return;
  prefs[id] = v; savePrefs();
});
$('#opacity').addEventListener('input', e => {
  const v = clamp(Number(e.target.value) || 100, 65, 100);
  prefs.opacity = v;
  $('#opacity-val').textContent = v + '%';
  card.style.setProperty('--card-opacity', (v / 100).toFixed(2));
});
$('#opacity').addEventListener('change', () => savePrefs());

$('#reset-show').addEventListener('click', () => { prefs = { ...PREF0, hide: [] }; savePrefs(); say('보이기·간격·테마·투명도를 처음대로 돌렸어요'); });
$('#refresh').addEventListener('click', () => act(() => call('refresh_usage', { vendor: 'all' })));
$('#vrefresh').addEventListener('click', e => {
  const b = e.target.closest('button[data-vendor]'); if (!b || b.disabled) return;
  act(() => call('refresh_usage', { vendor: b.dataset.vendor }));
});

$('#pro-cap').addEventListener('input', () => { proDirty = true; proEditGen++; });
$('#pro-days').addEventListener('input', () => { proDirty = true; proEditGen++; });
async function saveProConfig(resetNow) {
  const cap = parseInt($('#pro-cap').value, 10);
  const days = parseFloat($('#pro-days').value);
  if (!Number.isFinite(cap) || cap < 1 || cap > 10000) { say('주간 한도는 1~10,000 사이 정수여야 해요', true); return; }
  // P3-06: align min period_days with HTML input (`min="0.5"`).
  if (!Number.isFinite(days) || days < 0.5 || days > 366) { say('초기화 주기는 0.5~366일 사이여야 해요', true); return; }
  const resetAt = resetNow ? Date.now() : (proCfg && proCfg.reset_at ? proCfg.reset_at : Date.now());
  const plan = (S && S.pro && S.pro.plan) || null;
  await act(async () => {
    const m = await call('pro_config_save', { cap, resetAt, periodDays: days, plan });
    proDirty = false;
    return resetNow ? `웹 Pro 횟수를 지금 기준으로 초기화했어요(${cap}회 · ${days}일)` : m;
  }, true);
}
$('#proform').addEventListener('submit', e => { e.preventDefault(); saveProConfig(false); });
$('#pro-reset-now').addEventListener('click', () => saveProConfig(true));

async function pushAlertPrefs() {
  const next = {
    muted: $('#al-muted').checked,
    on_needs_input: $('#al-input').checked,
    on_quota: $('#al-quota').checked,
    on_fail: $('#al-fail').checked,
  };
  hostSettings = { ...hostSettings, alert: next };
  $('#al-rules').classList.toggle('dimmed', next.muted);
  applyGearMute();
  if (!tauri) return;
  try { await call('alert_prefs_set', { prefs: next }); say(next.muted ? '알림 소리를 껐어요' : '알림 설정을 저장했어요'); }
  catch (e) { say(String(e), true); }
}
for (const id of ['al-muted', 'al-input', 'al-quota', 'al-fail']) $(`#${id}`).addEventListener('change', pushAlertPrefs);
$('#al-test').addEventListener('click', () => {
  if (!tauri) { say('미리보기에서는 소리가 나지 않아요'); return; }
  call('test_chime').then(() => say('알림 소리를 재생했어요')).catch(e => say(String(e), true));
});

$('#autostart').addEventListener('change', e => {
  const enabled = e.target.checked;
  act(async () => {
    try { return await call('autostart_set', { enabled }); }
    catch (err) { e.target.checked = !enabled; throw err; }
  }, true);
});
function pushHotkey() {
  const enabled = $('#hk-en').checked;
  const hotkey = $('#hk-key').value;
  $('#hk-key').disabled = !enabled;
  act(async () => call('hotkey_set', { enabled, hotkey }), true);
}
$('#hk-en').addEventListener('change', pushHotkey);
$('#hk-key').addEventListener('change', pushHotkey);

for (const list of [$('#wlist'),$('#inspect-controls')]) list.addEventListener('change', e => {
  const sel = e.target.closest('select[data-act="max"]'); if (!sel) return;
  const name = sel.closest('.wrow').dataset.n;
  const maxRunning = parseInt(sel.value, 10);
  if (!Number.isFinite(maxRunning)) return;
  act(() => call('worker_set_max_running', { name, maxRunning }));
});
for (const list of [$('#wlist'),$('#inspect-controls')]) list.addEventListener('click', e => {
  const b = e.target.closest('.wrow button'); if (!b || b.disabled || wbusy) return;
  const name = b.closest('.wrow').dataset.n;
  switch (b.dataset.act) {
    case 'up': case 'down': case 'include': case 'exclude': {
      const expected = dispatchVersion(), action = b.dataset.act;
      act(()=>call('worker_dispatch',{name,action,expected})); break;
    }
    case 'del': wconfirm = { kind: 'del', name, expected: dispatchVersion() }; bconfirm = null; setSettingsSig = ''; render(); break;
    case 'reset': wconfirm = { kind: 'reset', name }; bconfirm = null; setSettingsSig = ''; render(); break;
    case 'cancel': wconfirm = null; setSettingsSig = ''; render(); break;
    // A hidden account's 「안 보이기」 goes with it: an account added again under the same name starts visible.
    case 'del-yes': act(async () => { const m = await call('worker_remove', { name, expected:wconfirm.expected }); prefs.hide = prefs.hide.filter(x => x !== 'cw:' + name); delete prefs.aliases['cw:'+name]; if(selection==='dest:cw:'+name) selection=''; savePrefs(); return m; }); break;
    case 'reset-yes': act(() => call('worker_reset_auth', { name })); break;
    case 'set-default': { const expected=dispatchVersion(); act(() => call('worker_dispatch', { name, action:'first', expected })); break; }
    case 'forget': act(() => call('worker_forget_limits', { name })); break;
    case 'login': act(() => call('worker_login', { name, status: false })); break;
    case 'status': act(() => call('worker_login', { name, status: true })); break;
  }
});
$('#blist').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || b.disabled) return;
  const fileName = b.closest('.brow').dataset.f;
  if (b.dataset.act === 'restore') { bconfirm = fileName; wconfirm = null; setSettingsSig = ''; render(); }
  else if (b.dataset.act === 'restore-no') { bconfirm = null; setSettingsSig = ''; render(); }
  else if (b.dataset.act === 'restore-yes') { act(() => call('worker_restore_backup', { fileName })); }
});
$('#wadd').addEventListener('submit', e => {
  e.preventDefault();
  const name = $('#wname-in').value.trim() || (wcache && wcache.suggest) || '';
  if (!name) { say('새 계정 이름을 적어 주세요', true); return; }
  act(async () => { const m = await call('worker_add', { name }); $('#wname-in').value = ''; return m; });
});

// Quietly refresh worker status/login-window badges while Settings stays open (VSM #11).
setInterval(() => {
  if (tauri && !document.hidden && ['map','set'].includes(card.dataset.mode) && !wbusy && !wconfirm && !bconfirm) {
    loadWorkers(true);
  }
}, 5000);

/* The bar's own width: what it shows plus its buttons. Shrinkable parts are measured by their
   content (scrollWidth), so the result does not depend on the window's current width. */
function barNeed() {
  const head = $('#bar'), cs = getComputedStyle(head);
  const kids = [...head.children].filter(k => !k.hidden && getComputedStyle(k).display !== 'none');
  let w = (parseFloat(cs.columnGap) || 0) * Math.max(0, kids.length - 1);
  for (const k of kids) w += k.id === 'mini' || k.id === 'counts' ? k.scrollWidth : k.getBoundingClientRect().width;
  const c = getComputedStyle(card);
  return Math.ceil(w + parseFloat(c.paddingLeft) + parseFloat(c.paddingRight) + 2);
}
/* ---------- Apple-inspired Dynamic Island surface morphs & liquid closing ---------- */
const surface = mode => $({ map: '#mapmode', pill: '#pillmode', set: '#setmode' }[mode] || '#none');
/* While the panel is open its window only grows. A window that changes size with every press shows an
   empty or shifted picture for a moment. */
let openW = 0, openH = 0;
let pendingMorph = null, morphTimer = 0;
let retractState = null, retractTimer = 0;
function clearMorph() {
  clearTimeout(morphTimer);
  morphTimer = 0;
  pendingMorph = null;
  delete card.dataset.morph;
  for (const n of [card, surface('map'), surface('pill'), surface('set')]) for (const a of n.getAnimations()) if (a.id === 'mode-morph') a.cancel();
  for (const k of card.querySelectorAll('#bar > *, #handle')) {
    for (const a of k.getAnimations()) if (a.id === 'head-arrive' || a.id === 'handle-settle') a.cancel();
  }
}
function cancelRetract() {
  clearTimeout(retractTimer);
  retractTimer = 0;
  if (!retractState) return;
  const st = retractState;
  retractState = null;
  delete card.dataset.retract;
  for (const a of st.anims) { a.onfinish = null; a.cancel(); }
}
function finishRetractNow() {
  if (!retractState) return;
  const { to, focus } = retractState;
  cancelRetract();
  setMode(to, focus, { instant: true });
}
function startRetract(prev, mode, focus) {
  clearMorph();
  cancelRetract();
  if (mode === 'mini' && tauri) {
    suspendReads();
    delete card.dataset.waiting;
  }
  if (mode !== 'set') store.set('relay.mode', mode === 'mini' ? 'fold' : mode);
  card.dataset.retract = mode === 'mini' ? 'to-mini' : 'to-fold';
  const anims = [];
  const curH = Math.max(24, card.offsetHeight);
  const curW = Math.max(66, card.offsetWidth);
  const rFrom = prev === 'map' || prev === 'set' ? '17px' : prev === 'pill' ? '16px' : '14px';
  let duration = 225;
  if (mode === 'mini' && prev === 'fold') {
    duration = 280;
    const xPct = Math.min(46, Math.max(22, Math.round((1 - WIDTH.mini / curW) * 50)));
    const yPct = Math.min(54, Math.max(30, Math.round((1 - 16 / curH) * 100)));
    anims.push(card.animate([
      { clipPath: `inset(0 0% 0% 0% round 0 0 ${rFrom} ${rFrom})`, opacity: 1, transform: 'none' },
      { clipPath: `inset(0 ${xPct}% ${yPct}% ${xPct}% round 0 0 10px 10px)`, opacity: 0.78, transform: 'translateY(-1px) scale(.97,.9)' }
    ], { id: 'mode-retract', duration, easing: 'cubic-bezier(.32,.72,0,1)', fill: 'forwards' }));
    for (const k of card.querySelectorAll('#bar > *')) {
      if (k.hidden || getComputedStyle(k).display === 'none') continue;
      anims.push(k.animate([
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: 'translateY(-2px)' }
      ], { id: 'head-leave', duration: 140, easing: 'ease-out', fill: 'forwards' }));
    }
  } else {
    // Only what is under the bar moves: the button just pressed must not sway with it. Opacity and a
    // small shift cost no redrawing, which a changing clip or scale does on every frame.
    duration = mode === 'mini' ? 130 : 110;
    const body = surface(prev);
    if (body && !body.hidden) anims.push(body.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-6px)' }], { id: 'mode-retract', duration, easing: 'ease-out', fill: 'forwards' }));
    if (mode === 'mini') for (const k of card.querySelectorAll('#bar > *')) {
      if (k.hidden || getComputedStyle(k).display === 'none') continue;
      anims.push(k.animate([{ opacity: 1 }, { opacity: 0 }], { id: 'head-leave', duration, easing: 'ease-out', fill: 'forwards' }));
    }
  }
  const st = retractState = { from: prev, to: mode, focus, anims };
  const complete = () => {
    if (retractState !== st) return;
    cancelRetract();
    setMode(mode, focus, { instant: true, fromRetract: true, prevOverride: prev });
  };
  if (anims[0]) anims[0].onfinish = complete;
  retractTimer = setTimeout(complete, duration + 60);
}
function armMorphSafety() {
  if (!pendingMorph || morphTimer) return;
  morphTimer = setTimeout(() => { morphTimer = 0; if (!card.dataset.waiting) commitMorph(); }, 95);
}
function stageMorph(prev, mode, fromRetract = false) {
  clearMorph();
  if (reduced || !prev || prev === mode) return;
  pendingMorph = { from: prev, to: mode, fromRetract };
  if (prev === 'mini' && mode === 'fold') card.dataset.morph = 'from-mini';
  else if (surface(mode) && !surface(prev)) card.dataset.morph = 'expand';
  else if (mode === 'mini') card.dataset.morph = fromRetract ? 'to-mini-dock' : 'to-mini';
  armMorphSafety();
}
function commitMorph() {
  if (!pendingMorph || card.dataset.waiting) return;
  const { from, to, fromRetract } = pendingMorph;
  clearTimeout(morphTimer);
  morphTimer = 0;
  pendingMorph = null;
  delete card.dataset.morph;
  if (reduced || typeof card.animate !== 'function') return;
  if (from === 'mini' && to === 'fold') {
    card.animate([
      { clipPath: 'inset(0 45% 48% 45% round 0 0 10px 10px)', opacity: 0.72, transform: 'translateY(-2px) scale(.97,.88)' },
      { clipPath: 'inset(0 0% 0% 0% round 0 0 14px 14px)', opacity: 1, transform: 'none' }
    ], { id: 'mode-morph', duration: 380, easing: 'cubic-bezier(.32,.72,0,1)' });
    for (const k of card.querySelectorAll('#bar > *')) {
      if (k.hidden || getComputedStyle(k).display === 'none') continue;
      k.animate([
        { opacity: 0, transform: 'translateY(-3px)' },
        { opacity: 1, transform: 'none' }
      ], { id: 'head-arrive', duration: 240, delay: 65, easing: 'cubic-bezier(.32,.72,0,1)', fill: 'backwards' });
    }
  } else if (surface(to)) {
    if (!surface(from)) surface(to).animate([{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }], { id: 'mode-morph', duration: 180, easing: 'cubic-bezier(.2,.8,.25,1)' });
  } else if (to === 'mini') {
    const handle = $('#handle');
    if (handle && typeof handle.animate === 'function') {
      handle.animate(fromRetract ? [
        { opacity: 0.88, transform: 'scale(1.04,1.08)' },
        { opacity: 1, transform: 'none' }
      ] : [
        { opacity: 0.5, transform: 'translateY(-4px) scale(.9)' },
        { opacity: 1, transform: 'translateY(.5px) scale(1.02)', offset: 0.68 },
        { opacity: 1, transform: 'none' }
      ], { id: 'handle-settle', duration: fromRetract ? 175 : 260, easing: 'cubic-bezier(.22,1.08,.36,1)' });
    }
  }
}

let lastSize = '', inFlightSize = null, desiredSize = null, resizeRetries = 0, fitQueued = false;
function pumpResize() {
  if (!tauri || inFlightSize || !desiredSize) return;
  const req = desiredSize;
  desiredSize = null;
  if (req.key === lastSize) { commitMorph(); return; }
  // VSM #31 + P2-10: single in-flight resize prevents out-of-order IPC responses from clobbering `lastSize`.
  inFlightSize = req.key;
  tauri.core.invoke('resize', { width: req.w, height: req.h, collapsed: req.collapsed }).then(seq => {
    if (seq > lastSeq) readLatest();
    inFlightSize = null;
    lastSize = req.key;
    resizeRetries = 0;
    if (!desiredSize) requestAnimationFrame(commitMorph);
    pumpResize();
  }).catch(() => {
    inFlightSize = null;
    if (!desiredSize && resizeRetries < 2) {
      resizeRetries++;
      desiredSize = req;
      setTimeout(pumpResize, 350);
    } else {
      commitMorph();
      pumpResize();
    }
  });
}
// Coalesced into one microtask, not a frame: a frame never comes while the page is hidden, and the
// width then stayed at the mode's minimum (seen in the preview 2026-11-26). Reading sizes forces
// the layout anyway.
function fit() {
  if (retractState || fitQueued) return;
  fitQueued = true;
  queueMicrotask(() => {
    fitQueued = false;
    if (retractState) return;
    // The window never grows past the screen (or the 900 the core allows); the list scrolls instead.
    const maxh = Math.min(900, (screen.availHeight || 900) - 6) + 'px';
    if (card.style.getPropertyValue('--maxh') !== maxh) card.style.setProperty('--maxh', maxh);
    const mode = card.dataset.mode;
    const base = WIDTH[mode] || WIDTH.pill;
    const maxw = Math.min(1400, Math.max(260,(screen.availWidth || 1400) - 16));
    const open = !!surface(mode);
    let w = mode === 'mini' ? base : Math.min(maxw, mode === 'map' || mode === 'set' ? base : Math.max(base,barNeed()));
    if (open) openW = w = Math.min(maxw, Math.max(w, openW)); else openW = openH = 0;
    const least = open && openH ? Math.min(openH, parseFloat(maxh)) + 'px' : '';
    if (card.style.minHeight !== least) card.style.minHeight = least;
    card.toggleAttribute('data-sized', !!least);
    if (document.body.style.width !== w + 'px') document.body.style.width = w + 'px';
    const morphing = !!(pendingMorph || card.dataset.morph || card.getAnimations().some(a => a.id === 'mode-morph'));
    const h = morphing ? card.offsetHeight : Math.ceil(card.getBoundingClientRect().height);
    if (open && h > openH) openH = h;
    const key = w + 'x' + h;
    if (key === lastSize && !inFlightSize) { if (pendingMorph && !card.dataset.waiting) requestAnimationFrame(commitMorph); return; }
    if (!tauri) { lastSize = key; if (pendingMorph) requestAnimationFrame(commitMorph); return; }
    if (pendingMorph && !card.dataset.waiting) armMorphSafety();
    desiredSize = { w, h, key, collapsed: mode === 'mini' };
    pumpResize();
  });
}
/* The first opening has to build and measure the whole panel, which stops the window for almost half a
   second. That is done once while the bar stands idle, out of sight. */
let warmed = false;
function warm() {
  if (warmed || !S || document.hidden || card.dataset.mode !== 'fold' || retractState || pendingMorph) return;
  warmed = true;
  const box = $('#mapmode');
  box.classList.add('warming');
  box.hidden = false;
  try { renderFlow(Date.now()); void box.offsetHeight; }
  finally { flow.pause(); deck.rest(); box.hidden = true; box.classList.remove('warming'); }
}
/* Emptying the program's memory makes the next opening read it all back in, from disk when memory is
   short: only once the window has been put away for five minutes. */
let trimTimer = 0;
function trimLater() {
  clearTimeout(trimTimer);
  trimTimer = setTimeout(() => { if (tauri && card.dataset.mode === 'mini') tauri.core.invoke('trim_memory').catch(() => {}); }, 300000);
}
/* The lines and nodes arrive only when the panel opens, not on every press inside it. */
let arriveTimer = 0;
function arrive(on) {
  clearTimeout(arriveTimer);
  card.toggleAttribute('data-arrive', on);
  if (on) arriveTimer = setTimeout(() => card.removeAttribute('data-arrive'), 1100);
}
/* mini: only a small handle · fold: the bar alone · pill: sessions under it · map: the dispatch map ·
   set: settings (the gear; it goes back where it was opened from) */
let beforeSet = 'fold', initializedMode = false;
function setMode(mode, focus, opts) {
  if (!WIDTH[mode]) mode = 'fold';
  const wasRetractingTo = retractState?.to || '';
  if (retractState && retractState.to === mode && !opts?.instant) return;
  cancelRetract();
  const prev = opts?.prevOverride || wasRetractingTo || (initializedMode ? card.dataset.mode : '');
  const isClosing = initializedMode && !opts?.instant && !reduced && !card.dataset.waiting && typeof card.animate === 'function' && prev && prev !== mode && (
    mode === 'mini' || (mode === 'fold' && (prev === 'map' || prev === 'pill' || prev === 'set'))
  );
  if (isClosing) {
    startRetract(prev, mode, focus);
    return;
  }
  initializedMode = true;
  if (quotaAnim) { quotaAnim.cancel(); quotaAnim = null; }
  if (mode!=='map') { flow.pause(); deck.rest(); }
  if (mode === 'set' && prev !== 'set') beforeSet = prev === 'mini' || !prev ? 'fold' : prev;
  card.dataset.mode = mode;
  arrive(mode === 'map' && (!prev || prev === 'fold' || prev === 'mini'));
  hold(260);
  stageMorph(prev, mode, !!opts?.fromRetract);
  $('#pillmode').hidden = mode !== 'pill';
  $('#mapmode').hidden = mode !== 'map';
  $('#setmode').hidden = mode !== 'set';
  const t = $('#toggle');
  t.hidden = mode === 'fold' || mode === 'mini' || mode === 'set';
  t.setAttribute('aria-expanded', String(mode === 'map')); t.textContent = mode === 'map' ? '작업 목록' : '작업 흐름'; t.title = t.textContent + ' 열기';
  const f = $('#fold'); f.setAttribute('aria-expanded', String(mode !== 'fold')); f.title = mode === 'fold' ? '펼치기' : '접기';
  const gear = $('#gear'); gear.setAttribute('aria-expanded', String(mode === 'set')); gear.title = mode === 'set' ? '설정 닫기' : (hostSettings && hostSettings.alert && hostSettings.alert.muted ? '설정 (알림 음소거됨)' : '설정');
  if (prev !== mode) { wconfirm = null; bconfirm = null; $('#flow-msg').hidden = true; }
  if (focus !== undefined) { selection = 'lead:'+focus; flowFilter = 'all'; }
  if (mode === 'map') warmed = true;
  if (mode === 'map' && prev !== 'map') loadWorkers(false);
  if (mode === 'fold' || mode === 'mini') {
    selection = ''; flowFilter='all'; $('#quota').hidden=true; $('#show-usage').setAttribute('aria-expanded','false');
  }
  // Settings are a passing visit: a restart opens where the user was before them.
  if (mode !== 'set') store.set('relay.mode', mode === 'mini' ? 'fold' : mode);
  document.body.style.width = Math.max(WIDTH[mode], surface(mode) ? openW : 0) + 'px';
  lastSize = ''; desiredSize = null;
  if (mode === 'set') {
    say(''); wconfirm = null; bconfirm = null; setSettingsSig = ''; lastWorkersRaw = '';
    setSettingsTab(setTab);
    loadWorkers();
    loadHostAndPro(true);
  }
  if (tauri && mode === 'mini') trimLater(); else clearTimeout(trimTimer);
  if (tauri && mode === 'mini') {
    suspendReads();
    delete card.dataset.waiting;
  } else if (tauri && prev === 'mini') {
    card.dataset.waiting = '연결 중…';
    document.getElementById('handle').dataset.status = card.dataset.waiting;
    restoreTimer = setTimeout(fit, 150);
    readLatest();
    return;
  }
  render();
}
const firstView = () => prefs.list ? 'pill' : 'map';
const foldToggle = () => setMode(card.dataset.mode === 'fold' ? firstView() : 'fold');
$('#toggle').addEventListener('click', e => { e.stopPropagation(); setMode(card.dataset.mode === 'map' ? 'pill' : 'map'); });
$('#fold').addEventListener('click', e => { e.stopPropagation(); card.dataset.mode === 'set' ? setMode('fold') : foldToggle(); });
$('#gear').addEventListener('click', e => { e.stopPropagation(); setMode(card.dataset.mode === 'set' ? beforeSet : 'set'); });
$('#hide').addEventListener('click', e => { e.stopPropagation(); setMode('mini'); });
$('#handle').addEventListener('click', () => card.dataset.waiting ? readLatest() : setMode('fold'));
$('#bar').addEventListener('click', e => { if (!e.target.closest('button')) card.dataset.mode === 'set' ? setMode(beforeSet) : foldToggle(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.target.closest('input,select')) return;
  if (wconfirm || bconfirm) { wconfirm=null; bconfirm=null; render(); return; }
  if (card.dataset.mode === 'map' && selection) { selectItem(''); return; }
  if (card.dataset.mode === 'map' && channels.isChannel(flowFilter)) { openView('all'); return; }
  setMode(card.dataset.mode === 'set' ? beforeSet : 'fold');
});
new ResizeObserver(() => fit()).observe(card);
document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });

/* ---------- start ---------- */
applyPrefs();
const savedMode = store.get('relay.mode');
setMode(savedMode === 'mini' ? 'fold' : savedMode || 'fold');
if (tauri) {
  const ready = probe => tauri.core.invoke('ui_ready', { probe }).catch(() => {});
  tauri.event.listen('relay://ping', () => ready(true)).catch(() => {});
  tauri.event.listen('relay://state', () => readLatest()).then(() => {
    ready(false);
    readLatest();
  }).catch(error => {
    console.warn('Relay state listener failed', error);
    readLatest();
  });
  tauri.event.listen('relay://hotkey', () => {
    const m = retractState ? retractState.to : card.dataset.mode;
    setMode(m === 'mini' || m === 'fold' ? firstView() : 'fold');
  });
  tauri.core.invoke('host_settings_get').then(s => { if (s) { hostSettings = s; applyGearMute(); } }).catch(() => {});
  lastMono = performance.now(); // grace period before the first state counts as "stopped"
} else {
  demo = true;
  $('#demo-badge').hidden = false;
  const s = document.createElement('script'); s.src = 'demo.js'; s.onload = () => { receive(window.RELAY_DEMO(Date.now())); setInterval(() => receive(window.RELAY_DEMO(Date.now())), 1000); }; document.head.append(s);
}
})();
