// Checks of the worker deck (headline, 12 hours, lanes, parallel runs, light on the links) with fixed states.
// NODE_PATH=<folder with playwright> RELAY_CHROMIUM=<browser> node scripts/deck-test.cjs
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const ui = path.resolve(__dirname, '../ui');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.RELAY_CHROMIUM || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1540, height: 920 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      const events = {};
      window.send = s => { window.frame = JSON.parse(JSON.stringify(s)); events['relay://state']({}); };
      window.__TAURI__ = {
        event: { listen: async (name, cb) => { events[name] = cb; } },
        core: { invoke: async cmd => cmd === 'latest_state' ? window.frame || null : null },
      };
    });
    await page.goto(pathToFileURL(path.join(ui, 'index.html')).href);
    await page.addScriptTag({ path: path.join(ui, 'demo.js') });
    // One swarm of three, one single run, one Claude job without a sender, two loose DeepSeek jobs.
    await page.evaluate(() => {
      const now = Date.now(), base = RELAY_DEMO(now);
      const hive = { key: 'ds:hive', label: 'DeepSeek · Hive', lane: 'deepseek_worker', vendor: null, provider: 'Hive' };
      const task = (id, state, steps = [], extra = {}) => ({ id, label: '일감 ' + id, state, steps, turn: steps.length || null, elapsed_ms: null, tokens: null, reason: null, ...extra });
      const step = (label, ago) => ({ kind: 'read', label, at: now - ago });
      const run = { id: 'ds-fast/1', dest_key: 'ds:hive', swarm: true, title: 'x · 스웜', model: 'V4.1 Flash 1214', provider: 'Hive', writes: false, state: 'running', reason: null, started_at: now - 30000, ended_at: null, max_turns: 20, total: 3, done: 1, failed: 0, tokens: 1500,
        tasks: [task('t1', 'done', [step('a.rs 읽기', 9000)], { elapsed_ms: 4200 }), task('t2', 'running', [step('b.rs 읽기', 6000), step('c.rs 읽기', 3000)]), task('t3', 'waiting')] };
      const job = (id, from, state, extra = {}) => ({ id, from_lead: from, origin_cwd: null, lane: 'deepseek_worker', dest: hive, model: 'V4.1 Flash 1214', effort: null, task: 'x · 스웜 3갈래', state, started_at: now - 30000, ended_at: state === 'running' ? null : now - 9000, reason: null, rerouted_from: null, tokens: null, from_hint: null, ...extra });
      const lane = (lane, runs, running, failed) => ({ lane, runs, running, failed, p50_ms: 4200, tokens: lane === 'deepseek_worker' ? 967036 : null, buckets: Array.from({ length: 24 }, (_, i) => i === 20 ? runs : 0) });
      window.state = { ...base, seq: 1, problems: [], origin_sessions: {}, channels: [{ channel: 'ds', id: 'ds-fast/1', model: 'V4.1 Flash 1214', node: 'Hive', title: 'x · 스웜 3갈래', state: 'running', started_at: now - 30000, ended_at: null }],
        dispatches: [job('ds-fast/1', 'L1', 'running'), job('loose1', null, 'done'), job('loose2', null, 'done')],
        fleet: { runs: [run], since: now - 12 * 3600000, bucket_ms: 1800000, rev: 1, lanes: [lane('deepseek_worker', 40, 1, 10), lane('claude_worker', 10, 0, 0)] } };
      send(state);
    });
    await page.waitForFunction(() => document.querySelector('#mini').children.length > 0);
    await page.click('#fold');
    await page.waitForFunction(() => document.querySelectorAll('#routes .route').length === 2);
    await page.waitForTimeout(500);

    const seen = await page.evaluate(() => {
      const q = s => document.querySelector(s), all = s => [...document.querySelectorAll(s)];
      const lit = c => { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 3; i < d.length; i += 4) if (d[i]) return true; return false; };
      return {
        number: q('#hero-num').getAttribute('aria-label'), sub: q('#hero-sub').textContent,
        first: q('#routes .route').title, bars: all('#hero-chart .bar').length, peak: q('.peak-word').textContent,
        groups: all('#live .group').length, cells: all('#live .cells i').map(i => i.className), count: q('#live .t-count').textContent,
        rows: all('#live .t-sub > .twig').map(n => n.dataset.phase), now: q('#live .step.now .s-tx').textContent,
        loose: all('#canvas .f-node.lead').filter(n => n.dataset.key.startsWith('lead:unlinked')).map(n => n.innerText.replace(/\s+/g, ' ')),
        leadOrder: all('#canvas .f-node.lead').sort((a, b) => a.offsetTop - b.offsetTop)[0].dataset.key,
        pending: q('#next-unlinked').textContent, light: lit(q('.comets')),
        overflow: q('#card').scrollWidth > q('#card').clientWidth + 1,
      };
    });
    assert.equal(seen.number, '1', 'one swarm with one task moving is one piece of work');
    assert.match(seen.sub, /12시간 50건 · 출력 967k 토큰 · 실패 20%/);
    assert.match(seen.first, /딥시크 · 12시간 40건\(80%\) · 도는 중 1 · 걸린 시간 가운데 값 4\.2초 · 실패 10건/);
    assert.equal(seen.bars, 24);
    assert.equal(seen.peak, '최대 50건');
    assert.deepEqual(seen.cells, ['done', 'run', 'wait']);
    assert.match(seen.count, /^1\/3 · 1\.5k 토큰$/);
    assert.deepEqual(seen.rows, ['done', 'run', 'wait'], 'tasks keep the order of the task file');
    assert.equal(seen.now, 'c.rs 읽기');
    assert.equal(seen.loose.length, 1, 'jobs of one lane without a sender share one row');
    assert.match(seen.loose[0], /요청 세션 미확인 딥시크 2건/);
    assert.equal(seen.pending, '미연결 2');
    assert.equal(seen.leadOrder, 'lead:L1', 'a session with work out stands first');
    assert.equal(seen.light, true, 'light moves on the live link');
    assert.equal(seen.overflow, false);

    // Pointing at a lane dims the others in the table and the chart, and leaves no trace afterwards.
    await page.hover('#routes .route[data-lane="claude_worker"]');
    assert.deepEqual(await page.evaluate(() => [document.querySelectorAll('#routes .dim').length, document.querySelectorAll('#hero-chart i.dim').length]), [1, 1]);
    await page.mouse.move(5, 5);
    assert.equal(await page.evaluate(() => document.querySelectorAll('#rail .dim,#hero-chart .dim').length), 0);

    // Endless motion is stepped by one clock while the panel is open: nothing loops on its own.
    const loops = () => page.evaluate(() => document.getAnimations().filter(a => a.effect.getTiming().iterations === Infinity).map(a => a.playState));
    await page.waitForTimeout(700);
    const stepped = await loops();
    assert.ok(stepped.length > 2 && stepped.every(x => x === 'paused'), 'loops share one clock: ' + stepped);
    const turn = () => page.evaluate(() => getComputedStyle(document.querySelector('#live .spin')).transform);
    const before = await turn();
    await page.waitForTimeout(230);
    assert.notEqual(await turn(), before, 'and they still move');

    // Filters count only what they show.
    await page.click('[data-filter="active"]');
    assert.equal(await page.isVisible('#next-unlinked'), false, 'finished jobs without a sender are not in 「진행 중」');
    await page.click('[data-filter="all"]');
    assert.equal(await page.textContent('#next-unlinked'), '미연결 2');

    // The task ends: same row, new state, nothing rebuilt.
    await page.evaluate(() => {
      window.row = [...document.querySelectorAll('#live .t-sub > .twig')][1];
      const t = state.fleet.runs[0].tasks[1];
      t.state = 'failed'; t.reason = '시간 초과'; state.fleet.runs[0].failed = 1; state.fleet.rev = 2; state.seq = 2;
      send(state);
    });
    await page.waitForFunction(() => window.row.dataset.phase === 'bad');
    assert.deepEqual(await page.evaluate(() => [row.isConnected, row.querySelector('.t-time').textContent, document.querySelector('#hero-num').getAttribute('aria-label')]), [true, '시간 초과', '1']);

    // A press swaps the picture and nothing else: the window keeps its size, the bar with its buttons
    // stands still, no content dims first (that reads as a blink) and nothing arrives again one by one.
    await page.evaluate(() => {
      window.moves = new Set();
      const look = () => { for (const a of document.getAnimations()) if (a.effect.getTiming().iterations !== Infinity) moves.add((a.animationName || a.id || a.transitionProperty) + '@' + (a.effect.target.id || a.effect.target.className.baseVal || a.effect.target.className)); };
      const step = () => { look(); window.watching = requestAnimationFrame(step); }; step();
    });
    const frame = () => page.evaluate(() => ['#card', '#brand', '#mini', '#gear', '#hide', '#fold'].map(q => { const r = document.querySelector(q).getBoundingClientRect(); return [q, r.x, r.y, q === '#card' ? r.width + 'x' + r.height : 0].join(' '); }).join(' | '));
    const place = await frame();
    for (const q of ['[data-filter="active"]', '[data-filter="ds"]', '[data-filter="cos"]', '[data-filter="all"]', '#canvas .f-node.lead', '#close-info', '#show-usage', '#show-usage', '#toggle', '#toggle', '#gear', '#stabs button[data-tab="window"]', '#gear']) {
      await page.click(q);
      assert.equal(await frame(), place, 'right after ' + q);
      await page.waitForTimeout(260);
      assert.equal(await frame(), place, 'a moment after ' + q);
    }
    const moves = await page.evaluate(() => { cancelAnimationFrame(watching); return [...moves]; });
    const swaps = /@(canvas|channel-view|flow-body|rail|rail .*|inspector|mapmode|pillmode|setmode|card|leads|spane.*|hero.*|pane.*)$/;
    assert.deepEqual(moves.filter(m => swaps.test(m) || /^(rise|unfold|grow|mode-morph|appear)@/.test(m)), [], 'no view fades, slides or arrives again');

    // The DeepSeek record list.
    await page.click('#routes .route[data-lane="deepseek_worker"]');
    await page.waitForFunction(() => !document.querySelector('#channel-view').hidden);
    assert.deepEqual(await page.evaluate(() => [document.querySelector('[data-filter="ds"]').getAttribute('aria-pressed'), document.querySelectorAll('.ch-item').length, document.querySelector('.ch-model em').textContent]), ['true', 1, 'x · 스웜 3갈래']);
    await page.click('[data-filter="all"]');

    // A picked destination opens its runs in the inspector, in place of the side panels.
    await page.click('#canvas .dest[data-key="dest:ds:hive"]');
    assert.deepEqual(await page.evaluate(() => [document.querySelector('#rail').hidden, document.querySelector('#inspect-fleet').hidden, document.querySelectorAll('#inspect-fleet .cells i').length]), [true, false, 3]);
    await page.click('#close-info');

    // Reduced motion: the light stops and the canvas is left empty. An older state without `fleet` still draws.
    await page.click('#gear'); await page.click('#stabs button[data-tab="window"]'); await page.click('#flow-quiet'); await page.click('#gear');
    await page.evaluate(() => { delete state.fleet; state.seq = 3; send(state); });
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => { const c = document.querySelector('.comets'), d = c.getContext('2d').getImageData(0, 0, c.width || 1, c.height || 1).data; return d.some(v => v); }), false);
    assert.equal(await page.isVisible('#routes-empty'), true);

    // Settings saved before the new look with 「자동」 turn dark once; a later choice of 「자동」 stays.
    const theme = async prefs => { await page.evaluate(p => localStorage.setItem('relay.prefs', JSON.stringify(p)), prefs); await page.reload(); return page.evaluate(() => document.documentElement.dataset.theme || 'auto'); };
    assert.equal(await theme({ theme: 'auto' }), 'dark');
    assert.equal(await theme({ theme: 'light' }), 'light');
    assert.equal(await theme({ theme: 'auto', look: 2 }), 'auto');
    assert.deepEqual(errors, []);
    console.log('deck checks passed');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
