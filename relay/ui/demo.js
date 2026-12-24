/* Example state for viewing the window in a plain browser (no Tauri). Never loaded inside Relay. */
window.RELAY_DEMO = (now) => {
  const m = 60000, t = Math.floor(now / 6000);
  const pick = (arr, off = 0) => arr[(t + off) % arr.length];
  const acts1 = [['read', 'turret.rs 읽는 중'], ['edit', 'combat/turret.rs 고치는 중'], ['test', 'cargo 실행 중'], ['think', '생각 중']];
  const acts3 = [['search', "'tail' 찾는 중"], ['edit', '파일 고치는 중'], ['test', '명령 실행 중']];
  const a1 = pick(acts1), a3 = pick(acts3, 1);
  const lead = (id, vendor, title, model, state, extra = {}) => ({ id, vendor, title, model, cwd: 'C:\\작업폴더\\' + title, started_at: now - 40 * m, updated_at: now - 5000, state, stop: null, activity: null, steps: [], ...extra });
  const dest = (key, label, lane, vendor, provider = null) => ({ key, label, lane, vendor, provider });
  const disp = (id, from, lane, d, model, task, state, ago, extra = {}) => ({ id, from_lead: from, origin_cwd: null, lane, dest: d, model, effort: null, task, state, started_at: now - ago, ended_at: state === 'running' ? null : now - 20000, reason: null, rerouted_from: null, tokens: null, ...extra });
  return {
    updated_at: now,
    problems: [],
    accounts: [
      { vendor: 'claude', account_key: 'a1', account_label: 'Max 20x · 혜지', windows: [{ label: '5시간', used_percent: 62, resets_at: now + 108 * m, reset_text: null, reached: false }, { label: '주간', used_percent: 41, resets_at: null, reset_text: 'Oct 29, 6am (Asia/Seoul)', reached: false }], source: 'live', observed_at: now - 4 * m, switched_at: null, note: null },
      { vendor: 'openai', account_key: 'o1', account_label: 'Pro · 계정 3f2a', windows: [{ label: '5시간', used_percent: 34, resets_at: now + 130 * m, reset_text: null, reached: false }, { label: '주간', used_percent: 88, resets_at: now + 30 * 60 * m, reset_text: null, reached: false }], source: 'live', observed_at: now - 1 * m, switched_at: null, note: null },
      { vendor: 'google', account_key: 'agy', account_label: 'Gemini · 안티그래비티·웹', windows: [
        { label: '5시간', used_percent: 23, resets_at: now + 170 * m, reset_text: null, reached: false },
        { label: '주간', used_percent: 0, resets_at: null, reset_text: '쓰기 전', reached: false },
        { label: '주간 · Argon', used_percent: 71, resets_at: now + 4 * 24 * 60 * m, reset_text: null, reached: false },
        { label: '웹 5시간', used_percent: 12, resets_at: now + 25 * m, reset_text: null, reached: false, observed_at: now - 95 * m },
        { label: '웹 주간', used_percent: 34, resets_at: now + 17 * 60 * m, reset_text: null, reached: false, observed_at: now - 95 * m },
      ], source: 'live', observed_at: now - 2 * m, switched_at: null, note: null },
    ],
    pro: { used: 3, cap: 50, since: now - 26 * 60 * m, resets_at: now + (7 * 24 - 26) * 60 * m },
    gemini: { agy: 'new…@gmail.com', agy_signed_out: false, agy_switched_at: now - 30 * m, web: 'abc…@gmail.com', web_switched_at: null },
    channels: [
      {channel:'cos', id:'d0', model:'GPT-6.2 Sol', node:'oldlap', state:'running', started_at:now-2*m, ended_at:null},
      {channel:'cos', id:'d3', model:'GPT-6 Pro', node:null, state:'done', started_at:now-12*m, ended_at:now-20000},
      {channel:'ais', id:'ais-demo-current', source_id:'L0', model:'gemini-4-carbon', node:null, state:'running', started_at:now-3*m, ended_at:null},
      ...[40,72,108,166,179,182,290,325,407,560,606,705,710,734,746,749,796,924,1032,1080,1250,1370].map((minutes,i)=>({
        channel:'ais', id:'ais-example-'+(700-i), model:['gemini-4-carbon','gemini-4-neon','gemini-4-argon'][i%3],
        node:null, state:i===1?'busy':i===9?'truncated':i===14?'timeout':'done',
        started_at:now-minutes*m, ended_at:now-minutes*m+27000+(i*5219)%93000
      })),
      ...[43,75,86,89,124,145,237,240,248,290,413,428,455,560,620,632,674].map((minutes,i)=>({
        channel:'cos',id:'cos-example-'+(400-i),model:['GPT-6.2 Sol','GPT-6 Pro','GPT-6.1 Sol'][i%3],
        node:i%3?'oldlap':null,state:i===2?'failed':i===7?'lost':'done',
        started_at:now-minutes*m,ended_at:now-minutes*m+54000+(i*7519)%127000
      }))
    ],
    ais: { running: 1, last_at: now - 3 * m, models: [
      { model:'gemini-4-carbon',label:'Carbon',sent_24h:7,refused_24h:0,state:'running',last_outcome:'answered',last_at:now-3*m },
      { model: 'gemini-4-argon', label: 'Argon', sent_24h: 7, refused_24h: 0, state: 'ok', last_outcome: 'answered', last_at: now - 108 * m },
      { model: 'gemini-4-neon', label: 'Neon', sent_24h: 6, refused_24h: 1, state: 'busy', last_outcome: 'model_busy', last_at: now - 72 * m },
    ] },
    worker_accounts: [
      { vendor: 'claude', account_key: 'worker2', account_label: '', windows: [{ label: '5시간', used_percent: 0, resets_at: null, reset_text: '초기화 지남 · 워커가 쓸 때 갱신', reached: false }, { label: '주간', used_percent: 0, resets_at: null, reset_text: '초기화 지남 · 워커가 쓸 때 갱신', reached: false }], source: 'cached', observed_at: now - 90 * m, switched_at: null, note: '워커가 쓸 때만 갱신' },
      { vendor: 'claude', account_key: 'worker5', account_label: '', windows: [{ label: '주간', used_percent: 0, resets_at: null, reset_text: '초기화 지남 · 워커가 쓸 때 갱신', reached: false }], source: 'cached', observed_at: now - 90 * m, switched_at: null, note: '워커가 쓸 때만 갱신' },
      { vendor: 'claude', account_key: 'worker4', account_label: '', windows: [{ label: '주간', used_percent: 45, resets_at: now + 3 * 24 * 60 * m, reset_text: null, reached: false }], source: 'cached', observed_at: now - 90 * m, switched_at: null, note: '워커가 쓸 때만 갱신' },
      { vendor: 'claude', account_key: 'worker6', account_label: '', windows: [{ label: '주간', used_percent: 100, resets_at: now + 2 * 24 * 60 * m, reset_text: null, reached: true }], source: 'cached', observed_at: now - 90 * m, switched_at: null, note: '워커가 쓸 때만 갱신' },
      { vendor: 'claude', account_key: 'worker3', account_label: '', windows: [{ label: '주간', used_percent: 0, resets_at: null, reset_text: '초기화 지남 · 워커가 쓸 때 갱신', reached: false }], source: 'cached', observed_at: now - 90 * m, switched_at: null, note: '워커가 쓸 때만 갱신' },
    ],
    leads: [
      lead('L1', 'claude', 'GAME 리메이크', 'Opus 5.5', 'working', { activity: { kind: a1[0], label: a1[1], started_at: now - (now % 6000) }, steps: acts1.map((a, i) => ({ kind: a[0], label: a[1].replace(' 중', ''), at: now - (4 - i) * m })) }),
      lead('L0', 'google', 'Relay 반중력 패치', 'Gemini 4 Neon xhigh', 'working', { activity: { kind: 'edit', label: 'antigravity.rs 고치는 중', started_at: now - 3 * m }, steps: [{ kind: 'read', label: 'engine.rs 읽는 중', at: now - 5 * m }, { kind: 'edit', label: 'antigravity.rs 고치는 중', at: now - 2 * m }] }),
      lead('L2', 'claude', '앱 화면 정리', 'Opus 5.5', 'needs_input', { activity: { kind: 'wait', label: '응답 필요', started_at: now - 2 * m } }),
      lead('L3', 'openai', 'codex-notch', 'GPT-6.1 Sol', 'working', { activity: { kind: a3[0], label: a3[1], started_at: now - (now % 6000) } }),
      lead('L4', 'claude', '기사 번역', 'Fable 5.1', 'stopped', { stop: { kind: 'quota', resets_at: now + 95 * m, detail: 'usage limit reached' } }),
      lead('L5', 'claude', '좀비', 'Opus 5.5', 'idle'),
    ],
    dispatches: [
      disp('w2', 'L1', 'claude_worker', dest('cw:worker2','Claude · worker2','claude_worker','claude','worker2'), 'Opus', '렌더링 오류 원인 분석', 'running', 4 * m),
      disp('w3', 'L0', 'claude_worker', dest('cw:worker3','Claude · worker3','claude_worker','claude','worker3'), 'Sonnet', '변경 내역 검토', 'done', 8 * m),
      disp('d0', 'L0', 'cos_web_gpt', dest('cos:oldlap:gpt-6-2-thinking', 'GPT-6.2 Sol · oldlap', 'cos_web_gpt', 'openai', 'oldlap'), 'GPT-6.2 Sol', 'antigravity_review', 'running', 2 * m, { effort: 'xhigh' }),
      disp('d0b', 'L0', 'subagent', dest('sub:google', 'Antigravity 하위 에이전트', 'subagent', 'google'), 'Gemini 4 Flash', 'research · 로그 분석', 'running', 1 * m),
      disp('d1', 'L1', 'deepseek_worker', dest('ds:coral', 'Coral 1', 'deepseek_worker', null, 'Coral 1'), 'V4.1 Flash', '대량 읽기 · 파일 42개', 'running', 3 * m, { effort: 'high' }),
      disp('d2', 'L1', 'codex_worker', dest('codex:gpt-6.1-sol', 'Codex · GPT-6.1 Sol', 'codex_worker', 'openai'), 'GPT-6.1 Sol', 'FRG 함선 GLB 마감', 'running', 9 * m, { effort: 'xhigh' }),
      disp('d3', 'L2', 'cos_web_gpt', dest('cos:gpt-6-pro', 'GPT-6 Pro · 웹', 'cos_web_gpt', 'openai'), 'GPT-6 Pro', '제안서 설계 검토', 'done', 12 * m),
      disp('d4', 'L3', 'subagent', dest('sub:codex', 'Codex 하위 작업', 'subagent', 'openai'), 'GPT-6.1 Sol', '파서 테스트 보강', 'running', 2 * m),
      disp('d5', 'L4', 'subagent', dest('sub:claude', 'Claude 하위 에이전트', 'subagent', 'claude'), 'Explore', '설정 파일 찾기', 'quota_stopped', 6 * m, { reason: '한도 소진으로 멈춤' }),
      disp('d6', null, 'web_gemini', dest('gweb:argon', 'Gemini Argon 보통 · 웹', 'web_gemini', 'google'), 'Argon 보통', '검수 기준을 보고 답하라', (t % 10) < 6 ? 'running' : 'done', 50000),
      disp('d7', 'L1', 'deepseek_worker', dest('ds:river2', 'River 2', 'deepseek_worker', null, 'River 2'), 'V4.1 Flash', '로그 대조 · 1,204줄', 'quota_stopped', 7 * m, { reason: '한도·잔액 부족으로 멈춤' }),
    ],
    meters: [
      { dest_key: 'ds:coral', fraction: null, label: '잔액 정보 없음', level: 'ok' },
      { dest_key: 'codex:gpt-6.1-sol', fraction: 0.88, label: '주간 88%', level: 'bad' },
      { dest_key: 'cos:gpt-6-pro', fraction: 0.06, label: '웹 Pro 3/50', level: 'ok' },
      { dest_key: 'sub:codex', fraction: 0.88, label: '주간 88%', level: 'bad' },
      { dest_key: 'sub:claude', fraction: 0.62, label: '5시간 62%', level: 'ok' },
      { dest_key: 'gweb:argon', fraction: 0.34, label: '웹 주간 34%', level: 'ok' },
      { dest_key: 'ds:river2', fraction: null, label: '한도·잔액 부족', level: 'bad' },
    ],
  };
};

/* A DeepSeek swarm whose tasks move through their steps, and the lanes' last 12 hours. */
window.RELAY_DEMO_FLEET = (now) => {
  const m = 60000, t = Math.floor(now / 2600), half = 30 * m;
  const since = Math.floor(now / half) * half - 23 * half;
  const names = [['a1', '수식 표 추출 · 1~12쪽'], ['a2', '표 머리말 정리'], ['b1', '회귀 시험 작성'], ['b2', '경계값 반례 찾기'], ['c1', '로그 1,204줄 대조'], ['c2', '용어 일치 확인'], ['d1', '문서 요약'], ['d2', '링크 점검']];
  const flow = [['read', 'numbers.rs 읽기'], ['search', 'notes.md에서 찾기'], ['edit', 'table.rs 고치기'], ['test', 'cargo 실행'], ['edit', 'table.rs 고치기'], ['test', 'rg 실행']];
  const cycle = t % 40;
  const tasks = names.map(([id, label], i) => {
    const begin = i * 2, end = begin + 9 + (i * 5) % 7;
    const at = k => now - (cycle - begin - k) * 2600;
    const state = cycle < begin ? 'waiting' : cycle < end ? 'running' : i === 5 ? 'failed' : 'done';
    const n = Math.max(0, Math.min(cycle - begin + 1, end - begin));
    const steps = Array.from({ length: n }, (_, k) => ({ kind: flow[(k + i) % 6][0], label: flow[(k + i) % 6][1], at: Math.round(at(k) / 1000) * 1000 })).slice(-5);
    return { id, label, state, steps, turn: n || null, max_turns: 40, elapsed_ms: ['done', 'failed'].includes(state) ? (end - begin) * 2600 : null, tokens: state === 'done' ? 1800 + i * 410 : null, reason: state === 'failed' ? '시간 초과' : null };
  });
  const done = tasks.filter(x => x.state === 'done').length, failed = tasks.filter(x => x.state === 'failed').length;
  const swarm = { id: 'ds-fast/demo', dest_key: 'ds:hive', swarm: true, title: '시험 문서 · 스웜', model: 'V4.1 Flash 1214', provider: 'Hive', writes: true, state: 'running', reason: null, started_at: now - (cycle + 1) * 2600, ended_at: null, max_turns: 40, total: names.length, done, failed, tokens: 1000 + done * 2600, tasks };
  const single = { id: 'ds-fast/single', dest_key: 'ds:hive', swarm: false, title: 'proposal · 작업', model: 'V4.1 Flash 1214', provider: 'Hive', writes: false, state: 'running', reason: null, started_at: now - 74000, ended_at: null, max_turns: 60, total: null, done: 0, failed: 0, tokens: null,
    tasks: [{ id: '', label: null, state: 'running', turn: 12, max_turns: 60, elapsed_ms: null, tokens: null, reason: null, steps: flow.slice(0, 3).map(([kind, label], i) => ({ kind, label, at: now - (now % 9000) - (3 - i) * 9000 })) }] };
  const wave = (a, b, p) => Array.from({ length: 24 }, (_, i) => Math.max(0, Math.round(a + b * Math.sin(i / p + a))));
  const lane = (lane, buckets, running, failed, p50_ms, tokens = null) => ({ lane, runs: buckets.reduce((x, y) => x + y, 0), running, failed, p50_ms, tokens, buckets });
  return { runs: [swarm, single], since, bucket_ms: half, rev: t, lanes: [
    lane('deepseek_worker', wave(6, 7, 2.1), 2, 11, 4200, 967036), lane('claude_worker', wave(2, 3, 3.2), 1, 3, 499000), lane('codex_worker', wave(1, 2, 2.7), 1, 1, 312000),
    lane('web_gemini', wave(2, 3, 1.7), 1, 9, 188000), lane('cos_web_gpt', wave(1, 2, 4.1), 1, 2, 96000), lane('openai_api', wave(0, 1, 5), 0, 0, 136594, 4785), lane('vertex', wave(1, 2, 1.3), 0, 0, null),
  ] };
};
{
  const base = window.RELAY_DEMO;
  window.RELAY_DEMO = now => {
    const s = base(now), fleet = window.RELAY_DEMO_FLEET(now), dest = { key: 'ds:hive', label: 'DeepSeek · Hive', lane: 'deepseek_worker', vendor: null, provider: 'Hive' };
    const [swarm, single] = fleet.runs;
    const row = (r, from, task) => ({ id: r.id, from_lead: from, origin_cwd: null, lane: 'deepseek_worker', dest, model: r.model, effort: 'high', task, state: r.state, started_at: r.started_at, ended_at: null, reason: null, rerouted_from: null, tokens: r.tokens });
    s.dispatches = [row(swarm, 'L1', swarm.title + ' 8갈래'), row(single, 'L3', single.title), ...s.dispatches.filter(d => d.id !== 'd1')];
    s.channels = s.channels.concat([swarm, single].map(r => ({ channel: 'ds', id: r.id, model: r.model, node: 'Hive', title: r.title, state: 'running', started_at: r.started_at, ended_at: null })),
      Array.from({ length: 34 }, (_, i) => ({ channel: 'ds', id: 'ds-fast/h' + i, model: i % 9 === 4 ? 'GLM 5.3 Flash' : i % 5 === 3 ? 'V4.1 Flash 1017' : 'V4.1 Flash 1214', node: i % 5 === 3 ? 'Superlinked' : 'Hive', title: ['digest · 스웜 20갈래', 'p1 · 작업', 'crosscheck · 작업'][i % 3], note: i % 7 === 2 ? '시간 초과' : undefined, state: i % 7 === 2 ? 'failed' : 'done', started_at: now - (6 + i * 19) * 60000, ended_at: now - (6 + i * 19) * 60000 + 3000 + (i * 7919) % 160000 })),
      Array.from({ length: 9 }, (_, i) => ({ channel: 'api', id: 'api/' + i, model: i % 3 ? 'Gemini 3.8 Flash' : 'GPT-6.3 Astra', node: i % 3 ? 'Vertex' : 'OpenAI API', title: ['설계 검토', '내레이션', '그림 견본'][i % 3], state: 'done', started_at: now - (15 + i * 61) * 60000, ended_at: now - (15 + i * 61) * 60000 + 48000 })));
    return { ...s, fleet };
  };
}
