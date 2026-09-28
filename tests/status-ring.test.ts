import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const rendererDir = path.resolve(__dirname, "..", "src", "renderer");

async function renderer(file: string): Promise<string> {
  return readFile(path.join(rendererDir, file), "utf8");
}

test("draws the limit as liquid instead of a clock face", async () => {
  const [styles, html, app, gauge] = await Promise.all([
    renderer("styles.css"),
    renderer("index.html"),
    renderer("app.js"),
    renderer("liquid-gauge.js"),
  ]);

  // The spinning hand and the rigid-body slosh were what made the gauge read as
  // a clock. Nothing may bring an angle-encoded element back.
  assert.doesNotMatch(styles, /\.ring-hand/);
  assert.doesNotMatch(styles, /session-hand-spin|session-hand-once/);
  assert.doesNotMatch(styles, /liquid-slosh-[1-4]/);
  assert.doesNotMatch(styles, /--liquid-level|--usage-progress|--slosh-/);
  assert.doesNotMatch(html, /ring-hand|limit-liquid|ring-inner/);
  assert.doesNotMatch(app, /triggerLiquidSlosh|updateLiquidMotion|LIQUID_WAVE_PATTERN_COUNT/);

  // Two counter-drifting waves, tweened by `transition: d`, on compositor-only
  // transforms. Losing any of these silently turns the surface flat again.
  assert.match(styles, /\.liquid-wave\s*\{[\s\S]*?transition:[\s\S]*?\bd 900ms/);
  assert.match(styles, /@keyframes liquid-drift-left\s*\{[\s\S]*?translateX\(-32px\)/);
  assert.match(styles, /@keyframes liquid-drift-right\s*\{[\s\S]*?translateX\(21px\)/);
  assert.match(styles, /\.liquid-gauge\.is-calm \.liquid-tilt[\s\S]*?animation:\s*none/);

  assert.match(gauge, /FRONT_WAVELENGTH = 32/);
  assert.match(gauge, /BACK_WAVELENGTH = 21/);
  assert.match(gauge, /Math\.sin\(/);
});

test("wires the gauge so the liquid is the limit and the ring is the plan", async () => {
  const app = await renderer("app.js");

  assert.match(app, /createLiquidGauge\(\{\s*vessel:\s*"circle"/);
  assert.match(app, /limitGauge\.setLevel\(hasGauge \? remaining \/ 100 : 0\)/);
  // Codex has a real quota; Claude has none locally, so its gauge carries the
  // context headroom instead. Both must still read as "how much is left".
  // The gauge counts one thing only: the weekly quota. It used to fall back to
  // context headroom while the quota loaded, which meant the same dial silently
  // changed units.
  assert.match(app, /const rate = primaryRate\(\);\s*const remaining = rate\?\.remainingPercent \?\? 0;/);
  assert.match(app, /gaugeKind", "weekly"/);
  assert.doesNotMatch(app, /usingContext/);
  assert.match(app, /useGaugeVessel\(isClaude \? "well" : "circle"\)/);
  assert.match(app, /limitGauge\.setArc\(/);
  assert.match(app, /step\.status === "completed"/);
  assert.match(app, /limitGauge\.setActive\(liquidActiveSessions > 0\)/);
  assert.match(app, /function activeLiquidSessionCount\(\)/);

  // Folding parks the animation; leaving it running was the idle-CPU leak.
  assert.match(app, /if \(folded && !foldTransition\) \{\s*limitGauge\.setActive\(false\);/);
});

test("keeps a folded notch legible as running", async () => {
  const styles = await renderer("styles.css");

  // Folded, the notch is a 14px sliver. With no signal it reads as "not
  // running" — which is how the user reported it.
  assert.match(styles, /body\.folded \.notch::after[\s\S]{0,200}?background: var\(--status-color\)/);
  // Working reads by brightness (idle is dimmed), not by a looping pulse: under
  // software compositing a pulse redraws the window 60 times a second.
  assert.match(styles, /body\.folded\[data-mode="idle"\] \.notch::after \{\s*opacity: 0\.3;/);
  assert.doesNotMatch(styles, /body\.folded\[data-mode="(working|thinking)"\] \.notch::after/);
  // Attention must not stay quiet behind a fold.
  assert.match(styles, /body\.folded:not\(\[data-attention="none"\]\) \.notch::after/);
  assert.match(styles, /@keyframes folded-pulse/);
});

test("keeps the gauge out of the renderer's module system", async () => {
  const [gauge, html] = await Promise.all([renderer("liquid-gauge.js"), renderer("index.html")]);

  // The renderer is sandboxed and loads classic scripts, so the gauge must not
  // emit CommonJS glue and must load before app.js reads it.
  assert.doesNotMatch(gauge, /\brequire\s*\(/);
  assert.doesNotMatch(gauge, /\bexports\b/);
  const gaugeTag = html.indexOf("liquid-gauge.js");
  const appTag = html.indexOf("app.js");
  assert.ok(gaugeTag > 0 && appTag > gaugeTag, "liquid-gauge.js must be loaded before app.js");
});
