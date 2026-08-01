import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

test("keeps liquid calm while idle and scales continuous motion with active sessions", async () => {
  const stylesPath = path.resolve(__dirname, "..", "src", "renderer", "styles.css");
  const htmlPath = path.resolve(__dirname, "..", "src", "renderer", "index.html");
  const appPath = path.resolve(__dirname, "..", "src", "renderer", "app.js");
  const styles = await readFile(stylesPath, "utf8");
  const html = await readFile(htmlPath, "utf8");
  const app = await readFile(appPath, "utf8");

  assert.match(styles, /--usage-progress:\s*0%/);
  assert.match(styles, /--liquid-level:\s*0%/);
  assert.match(styles, /var\(--center-signal\) 0 var\(--usage-progress\)/);
  assert.match(styles, /\.limit-liquid\s*\{[\s\S]*height:\s*calc\(var\(--liquid-level\) \+ 4px\)/);
  assert.match(styles, /\.limit-liquid\s*\{[\s\S]*rgba\(var\(--usage-rgb\), 0\.94\)/);
  assert.match(styles, /\.limit-ring:hover \.ring-inner > #limit-value/);
  assert.match(styles, /\.ring-inner > #limit-value\s*\{[\s\S]*opacity:\s*0/);
  assert.match(styles, /--liquid-slosh-duration:\s*1600ms/);
  assert.match(styles, /var\(--slosh-x-neg\)/);
  assert.match(styles, /animation:\s*liquid-slosh-1 var\(--liquid-slosh-duration\)/);
  assert.match(styles, /\.brand::before\s*\{[\s\S]*background:\s*var\(--center-signal\)/);
  assert.match(styles, /\.ring-hand\s*\{[\s\S]*background:\s*var\(--center-signal\)/);
  assert.match(styles, /\.ring-hand\s*\{[\s\S]*z-index:\s*2/);
  assert.match(styles, /\.ring-inner > #limit-value\s*\{[\s\S]*z-index:\s*4/);
  assert.match(styles, /body\[data-mode="working"\] \.ring-hand/);
  assert.match(styles, /body\[data-mode="waiting"\] \.ring-hand/);
  for (const pattern of [1, 2, 3, 4]) {
    assert.match(styles, new RegExp(`@keyframes liquid-slosh-${pattern}`));
    assert.match(styles, new RegExp(`data-wave="${pattern}"`));
  }
  assert.match(html, /id="limit-liquid" class="limit-liquid"/);
  assert.match(app, /const LIQUID_WAVE_PATTERN_COUNT = 4/);
  assert.match(app, /function activeLiquidSessionCount\(\)/);
  assert.match(app, /session\.mode === "thinking" \|\| session\.mode === "working"/);
  assert.match(app, /function updateLiquidMotion\(activeSessions/);
  assert.match(app, /if \(nextCount === 0\)[\s\S]*stopLiquidSlosh\(\)/);
  assert.match(app, /if \(liquidMotionSessionCount > 0\)\s*triggerLiquidSlosh\(\)/);
  assert.match(app, /1_600 - step \* 140/);
  assert.match(app, /1\.8 \+ step \* 0\.45/);
  assert.match(app, /if \(pattern === lastLiquidWavePattern\)/);
  assert.doesNotMatch(app, /previousLiquidRemaining/);
  assert.doesNotMatch(styles, /@keyframes session-ring-spin/);
});
