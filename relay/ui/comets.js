/* Light travelling along the live links of the work flow. One small canvas over the visible part of
   the link column; it runs only while something runs and the panel is open.
   Its clock also steps every endless CSS animation in the card. Relay draws without a GPU, and loops
   that each tick on their own make the window repaint on nearly every screen refresh; stepped
   together they share one repaint. */
window.createComets = function createComets({ wrap, canvas: host }) {
  const layer = document.createElement('canvas');
  layer.className = 'comets';
  layer.setAttribute('aria-hidden', 'true');
  host.append(layer);
  const ctx = layer.getContext('2d');
  const FRAME_MS = 1000 / 20, LOOP_EVERY = 2, ADOPT_EVERY = 10, SPEED = 118, TRAIL = 9, GAP = 5.5, SAMPLES = 72;
  const card = wrap.closest('.card') || wrap;
  let tracks = [], timer = 0, raf = 0, tick = 0, loops = [], w = 0, h = 0, focus = null;

  const cubic = (a, b, c, d, t) => { const u = 1 - t; return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d; };
  /* The same curve flow.js draws in its 400 × 1000 view box, walked at an even pace in pixels. */
  function trace(link, width, height) {
    const sx = width / 400, sy = height / 1000, { a, b, c } = link;
    const raw = [];
    const half = SAMPLES / 2;
    for (let i = 0; i <= half; i++) { const t = i / half; raw.push([cubic(0, 78, 80, 158, t) * sx, cubic(a, a, b, b, t) * sy]); }
    for (let i = 0; i <= half; i++) { const t = i / half; raw.push([cubic(242, 320, 322, 400, t) * sx, cubic(b, b, c, c, t) * sy]); }
    const at = [0];
    for (let i = 1; i < raw.length; i++) at.push(at[i - 1] + Math.hypot(raw[i][0] - raw[i - 1][0], raw[i][1] - raw[i - 1][1]));
    return { raw, at, length: at[at.length - 1] };
  }
  function point(track, s) {
    const { raw, at } = track;
    let lo = 0, hi = at.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (at[mid] <= s) lo = mid; else hi = mid; }
    const span = at[hi] - at[lo] || 1, k = (s - at[lo]) / span;
    return [raw[lo][0] + (raw[hi][0] - raw[lo][0]) * k, raw[lo][1] + (raw[hi][1] - raw[lo][1]) * k];
  }
  const noise = (seed, i) => { const x = Math.sin(seed * 12.9898 + i * 78.233) * 43758.5453; return x - Math.floor(x); };

  function size() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const nw = layer.clientWidth, nh = Math.min(wrap.clientHeight, host.clientHeight);
    layer.style.height = nh + 'px';
    if (nw === w && nh === h && layer.width === Math.round(nw * dpr)) return;
    w = nw; h = nh;
    layer.width = Math.round(nw * dpr); layer.height = Math.round(nh * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function draw(now) {
    const top = wrap.scrollTop;
    ctx.clearRect(0, 0, w, h);
    for (const t of tracks) {
      const quiet = focus && !focus(t.link);
      ctx.fillStyle = t.color;
      const lap = t.length + TRAIL * GAP;
      for (let i = 0; i < t.count; i++) {
        const head = (now / 1000 * SPEED * t.pace + t.offsets[i] * lap) % lap;
        for (let k = TRAIL; k >= 0; k--) {
          const s = head - k * GAP;
          if (s < 0 || s > t.length) continue;
          const [x, y] = point(t, s);
          const py = y - top;
          if (py < -6 || py > h + 6) continue;
          const fade = 1 - k / (TRAIL + 1);
          ctx.globalAlpha = (quiet ? .12 : 1) * (k ? fade * fade * .62 : 1);
          ctx.beginPath(); ctx.arc(x, py, k ? .7 + fade * 1.1 : 2.3, 0, 6.2832); ctx.fill();
          if (!k && !quiet) { ctx.globalAlpha = .16; ctx.beginPath(); ctx.arc(x, py, 6, 0, 6.2832); ctx.fill(); }
        }
      }
    }
    ctx.globalAlpha = 1;
  }
  /* Setting the time of a cancelled animation would bring it back, so those are dropped first. */
  const alive = a => a.playState !== 'idle';
  function adopt() {
    loops = card.getAnimations({ subtree: true }).filter(a => a.effect?.getTiming().iterations === Infinity);
    for (const a of loops.filter(a => a.playState === 'running')) a.pause();
  }
  function release() {
    for (const a of loops.filter(alive)) a.play();
    loops = [];
  }
  function frame(now) {
    raf = 0;
    timer = setTimeout(() => { timer = 0; raf = requestAnimationFrame(frame); }, FRAME_MS - 6);
    if (tick % ADOPT_EVERY === 0) adopt();
    // Read all, then set all: a read after each setting recomputes every style once per loop.
    if (tick % LOOP_EVERY === 0) { loops = loops.filter(alive); for (const a of loops) a.currentTime = now; }
    tick++;
    draw(now);
  }
  const running = () => !!(raf || timer);
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', e => { if (e.matches) stop(); });
  function start() { if (!running()) { tick = 0; raf = requestAnimationFrame(frame); } }
  function stop() {
    if (raf) cancelAnimationFrame(raf);
    clearTimeout(timer);
    raf = timer = 0;
    release();
    if (w) ctx.clearRect(0, 0, w, h);
  }
  function place() { layer.style.top = wrap.scrollTop + 'px'; }
  wrap.addEventListener('scroll', () => { place(); if (running()) draw(performance.now()); }, { passive: true });
  new ResizeObserver(() => { if (!running()) return; size(); if (w && h) retrace(); else stop(); }).observe(wrap);
  function retrace() {
    const height = host.clientHeight;
    for (const t of tracks) Object.assign(t, trace(t.link, w, height));
  }
  return {
    /* links: { id, a, b, c, count, color } with heights in thousandths of the canvas. */
    set(links, on) {
      if (!on) { tracks = []; stop(); return; }
      size(); place();
      const height = host.clientHeight;
      tracks = links.map(link => {
        const seed = [...link.id].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) % 9973, 7);
        const count = Math.min(9, 2 + link.count);
        return { link, color: link.color, count, pace: .86 + noise(seed, 1) * .3,
          offsets: Array.from({ length: count }, (_, i) => (i + noise(seed, i + 2) * .8) / count), ...trace(link, w, height) };
      });
      // Loops that came with this picture join the clock on its next step.
      tick = 0;
      if (w && h) start(); else stop();
    },
    focus(test) { focus = test; },
    stop,
    get running() { return running(); },
  };
};
