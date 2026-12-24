// Run with Node and Playwright. RELAY_BASE_UI optionally points to the previous ui folder.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const current = path.resolve(__dirname, '../ui');
const baseline = process.env.RELAY_BASE_UI;

async function open(browser, dir, legacy = false) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(legacy => {
    const events = {};
    const stats = window.stats = { reads: 0, size: null };
    window.send = () => events['relay://state']({payload: legacy ? window.frame : null});
    window.ping = () => events['relay://ping']({});
    window.hotkey = () => events['relay://hotkey']({});
    window.__TAURI__ = {
      event: { listen: async (event, cb) => { events[event] = cb; } },
      core: { invoke: async (cmd, args) => {
        if (cmd === 'ui_ready' && args.probe) stats.pong = (stats.pong||0)+1;
        if (cmd === 'resize') {
          stats.size=args;
          if (!args.collapsed && window.raceFrame) {
            window.frame=window.raceFrame;window.raceFrame=null;
            return 11;
          }
        }
        if (cmd !== 'latest_state') return null;
        stats.reads++;
        if (window.hold) return new Promise(resolve => { window.release = resolve; });
        if (window.fail) throw new Error('test error');
        return window.frame ? (legacy ? window.frame : JSON.parse(window.frame)) : null;
      } }
    };
  }, legacy);
  await page.goto(pathToFileURL(path.join(dir,'index.html')).href);
  await page.addScriptTag({path:path.join(dir,'demo.js')});
  await page.evaluate(full => {
    const now = 1800000000000;
    const s = window.RELAY_DEMO(now);
    s.channels = Array.from({length:96},(_,i)=>({
      id:'row-'+i, channel:i<47?'cos':'ais', model:'demo', state:'done',
      started_at:now-100000-i*1000, ended_at:now-90000-i*1000, source_id:'test-'+i
    }));
    if (full) {
      const expand = (arr,n) => Array.from({length:n},(_,i)=>({...arr[i%arr.length],id:'mock-'+i}));
      s.leads = expand(s.leads,21);
      s.dispatches = expand(s.dispatches,40);
      s.channels = expand(s.channels,105).map(r=>({...r,id:'history-'+r.id}));
    }
    window.make = (seq,msg) => JSON.stringify({...s,seq,problems:msg?[msg]:[]});
    window.frame = window.make(1,'ready'); window.send();
  }, process.argv.includes('--full'));
  await page.waitForFunction(()=>document.querySelector('#problems').textContent === 'ready', null,{timeout:5000});
  return {page,errors};
}

async function run(browser, dir, legacy) {
  const {page,errors} = await open(browser,dir,legacy);
  const result = await page.evaluate(async () => {
    const $ = id=>document.getElementById(id);
    const frames=Array.from({length:120},(_,i)=>make(i+2,'frame '+(i+2)));
    $('hide').click();
    const deadline = performance.now() + 500;
    while (!stats.size?.collapsed && performance.now() < deadline) await new Promise(resolve=>setTimeout(resolve,15));
    const {reads,size}=stats;
    const parse=JSON.parse;
    let decodes=0;
    JSON.parse=function(text,...args) { if(typeof text==='string' && text.includes('"seq":')) decodes++; return parse(text,...args); };
    const label=$('handle').innerText.trim();
    const start=performance.now();
    for(const data of frames) {
      window.frame=data;
      send();
      await Promise.resolve();
    }
    const foldedMs=performance.now()-start;
    const hiddenReads=stats.reads-reads, hiddenDecodes=decodes;
    $('handle').click();
    for(let n=0;n<12;n++) await Promise.resolve();
    const processedMs=performance.now()-start;
    const fresh=$('problems').textContent==='frame 121';
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    JSON.parse=parse;
    return {foldedMs,processedMs,fresh,hiddenDecodes,decodes,cycleMs:performance.now()-start, bytes:new TextEncoder().encode(frames[0]).length,
      label, size, hiddenReads, final:$('problems').textContent, mode:$('card').dataset.mode, width:stats.size.width};
  });
  await page.close();
  assert.deepEqual(errors,[]);
  assert.equal(result.fresh,true);
  assert.equal(result.hiddenDecodes,legacy?120:0);
  assert.equal(result.decodes,legacy?120:1);
  assert.equal(result.final,'frame 121');
  assert.equal(result.mode,'fold');
  assert.ok(result.width>=280);
  return result;
}

async function check(browser) {
  const {page,errors}=await open(browser,current);
  await page.evaluate(()=>{document.getElementById('hide').click()});
  await page.reload();
  assert.equal(await page.getAttribute('#card','data-mode'),'fold');
  await page.addScriptTag({path:path.join(current,'demo.js')});
  await page.evaluate(()=>{
    const s=RELAY_DEMO(Date.now());
    window.make=(seq,msg)=>JSON.stringify({...s,seq,problems:[msg]});
    window.frame=make(2,'after restart'); send();
  });
  await page.waitForFunction(()=>document.querySelector('#problems').textContent==='after restart',null,{timeout:5000});
  await page.evaluate(()=>{
    window.hold=true;
    window.frame=make(3,'first'); send();
    window.frame=make(4,'last'); send(); send();
    window.hold=false;
    window.release(JSON.parse(make(3,'first')));
  });
  const wait = msg=>page.waitForFunction(m=>document.querySelector('#problems').textContent===m,msg,{timeout:5000});
  await wait('last');
  await page.evaluate(()=>{window.frame=make(2,'late');send()});
  await page.waitForTimeout(30);
  assert.equal(await page.textContent('#problems'),'last');
  await page.evaluate(()=>{window.fail=true;send()});
  await page.waitForTimeout(30);
  await page.evaluate(()=>{window.fail=false;window.frame=make(5,'ok');send()});
  await wait('ok');
  await page.evaluate(()=>{
    window.hold=true;
    window.frame=make(6,'delayed');
    send();
    document.getElementById('hide').click();
    window.hold=false;
    window.fail=true;
    window.frame=make(7,'recovered');
    document.getElementById('handle').click();
    window.release(JSON.parse(make(6,'delayed')));
  });
  // Steps that must come within a few milliseconds of each other run inside the page: from out here a busy
  // machine can take longer than the app's own retry (200 ms) or closing move (130 ms).
  const problemsShown = await page.evaluate(async()=>{
    while (!document.getElementById('card').hasAttribute('data-waiting')) await new Promise(r=>setTimeout(r,5));
    const shown = !!document.getElementById('problems').getClientRects().length;
    window.fail=false;
    return shown;
  });
  assert.equal(problemsShown,false);
  await wait('recovered');
  assert.equal(await page.isVisible('#problems'),true);
  await page.evaluate(()=>{window.ping()});
  await page.waitForFunction(()=>stats.pong===1,null,{timeout:1500});
  await page.click('#hide');
  await page.evaluate(()=>{window.frame=make(8,'newest');hotkey()});
  await wait('newest');
  assert.equal(await page.getAttribute('#card','data-mode'),'map');
  await page.evaluate(()=>{
    window.hold=true;
    window.frame=make(9,'after-timeout');
    document.getElementById('hide').click();
    document.getElementById('handle').click();
    window.startReads=stats.reads;
    send(); send();
  });
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(()=>stats.size.collapsed),false);
  const rereads = await page.evaluate(async()=>{
    const later = ms => new Promise(r=>setTimeout(r,ms));
    window.hold=false;window.fail=true;window.release(null);
    await later(80);
    const soon = stats.reads-window.startReads;
    await later(750);
    return [soon,stats.reads-window.startReads];
  });
  assert.deepEqual(rereads,[0,2]);
  await page.evaluate(()=>{window.fail=false;document.getElementById('handle').click()});
  await wait('after-timeout');
  await page.evaluate(()=>{
    document.getElementById('hide').click();
    window.frame=make(10,'first read');
    window.raceFrame=make(11,'during resize');
  });
  await page.waitForFunction(()=>stats.size.collapsed);
  await page.click('#handle');
  await wait('during resize');
  // Motion & segmented-control regression checks: rapid mode hops & interruptible closing retractions never leak state.
  for (const id of ['fold', 'gear', 'hide', 'handle', 'gear', 'fold']) {
    await page.click('#' + id);
    await page.waitForTimeout(35);
  }
  await page.waitForTimeout(360);
  const motionCheck = await page.evaluate(() => {
    const card = document.getElementById('card');
    const badAria = [...document.querySelectorAll('.seg-indicator')].some(el => el.hasAttribute('aria-selected') || el.hasAttribute('aria-checked'));
    return {
      morphAttr: card.hasAttribute('data-morph'),
      retractAttr: card.hasAttribute('data-retract'),
      mode: card.dataset.mode,
      height: stats.size.height,
      badAria,
    };
  });
  assert.equal(motionCheck.morphAttr, false);
  assert.equal(motionCheck.retractAttr, false);
  assert.equal(motionCheck.badAria, false);
  assert.ok(motionCheck.height >= 28);
  // Smooth closing retraction: fold -> mini enters data-retract then completes cleanly to mini (66x16).
  const midRetract = await page.evaluate(() => { document.getElementById('hide').click(); return document.getElementById('card').dataset.retract; });
  assert.equal(midRetract, 'to-mini');
  await page.waitForFunction(() => document.getElementById('card').dataset.mode === 'mini' && !document.getElementById('card').hasAttribute('data-retract'), null, { timeout: 1500 });
  assert.equal(await page.evaluate(() => stats.size.collapsed), true);
  // Interruptible retraction: open map, start retracting via #hide, interrupt mid-flight via hotkey -> lands cleanly in map.
  await page.click('#handle');
  await page.waitForFunction(() => document.getElementById('card').dataset.mode === 'fold', null, { timeout: 1500 });
  await page.click('#fold');
  await page.waitForFunction(() => document.getElementById('card').dataset.mode === 'map', null, { timeout: 1500 });
  // Smooth #quota open and close retraction.
  await page.click('#show-usage');
  assert.equal(await page.evaluate(() => document.getElementById('quota').hidden), false);
  await page.click('#show-usage');
  await page.waitForFunction(() => document.getElementById('quota').hidden === true, null, { timeout: 1500 });
  await page.evaluate(async () => {
    document.getElementById('hide').click();
    await new Promise(r => setTimeout(r, 45));
    window.frame = make(12, 'interrupted'); hotkey();
  });
  await wait('interrupted');
  assert.equal(await page.getAttribute('#card', 'data-mode'), 'map');
  assert.equal(await page.evaluate(() => document.getElementById('card').hasAttribute('data-retract')), false);
  // Settings tab sliding indicator tracks selected tab cleanly without ARIA leakage.
  await page.click('#gear');
  await page.waitForTimeout(120);
  await page.click('#stabs button[data-tab="window"]');
  await page.waitForTimeout(120);
  const segOk = await page.evaluate(() => {
    const ind = document.querySelector('#stabs .seg-indicator');
    const active = document.querySelector('#stabs button[data-tab="window"]');
    return ind && ind.classList.contains('ready') && parseFloat(ind.style.width) > 0 && ind.style.transform.includes(String(active.offsetLeft));
  });
  assert.equal(segOk, true);
  // Reduced motion (quiet mode) suppresses data-morph and closes instantaneously without data-retract.
  await page.click('#flow-quiet');
  await page.click('#hide');
  const quietCheck = await page.evaluate(() => {
    const c = document.getElementById('card');
    return { mode: c.dataset.mode, morph: c.hasAttribute('data-morph'), retract: c.hasAttribute('data-retract') };
  });
  assert.deepEqual(quietCheck, { mode: 'mini', morph: false, retract: false });
  assert.deepEqual(errors,[]);
  await page.close();
}

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.RELAY_CHROMIUM || undefined});
  try {
    if (process.argv.includes('--before')) {
      const old=await run(browser,baseline || current,true);
      console.log(JSON.stringify(old));
      assert.match(old.label,/Relay/);
      return;
    }
    const once=await run(browser,current,false);
    assert.match(once.label,/Relay/);
    assert.ok(once.size.height>=14 && once.size.height<=18);
    assert.ok(once.size.width>=56 && once.size.width<=76);
    assert.equal(once.hiddenReads,0);
    await check(browser);
    console.log('window checks passed',JSON.stringify(once));
    if (baseline) {
      for(let i=0;i<6;i++) {
        for(const legacy of i%2?[false,true]:[true,false]) {
          const result=await run(browser,legacy?baseline:current,legacy);
          console.log(JSON.stringify({i,legacy,...result}));
        }
      }
    }
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
