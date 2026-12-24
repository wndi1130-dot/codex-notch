import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  isMarkerFresh,
  isProcessAlive,
  readRuntimeMarker,
  writeRuntimeMarker,
  RUNTIME_MARKER_HEARTBEAT_MS,
  RUNTIME_MARKER_STALE_MS,
} from "../src/main/runtime-marker";

function withMarkerDirectory(body: (filePath: string, directory: string) => void): void {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codex-notch-marker-"));
  try {
    body(path.join(directory, "runtime.json"), directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("beats the marker in place and leaves nothing half-written behind", () => {
  withMarkerDirectory((filePath, directory) => {
    writeRuntimeMarker(filePath, { pid: 4242, startedAt: 1_000, heartbeatAt: 1_000 });
    writeRuntimeMarker(filePath, { pid: 4242, startedAt: 1_000, heartbeatAt: 61_000 });

    assert.deepEqual(readRuntimeMarker(filePath), {
      pid: 4242,
      startedAt: 1_000,
      heartbeatAt: 61_000,
    });
    // The reader runs on the agent's critical path, so the replacement is a
    // rename and the temporary file never outlives the write.
    assert.deepEqual(readdirSync(directory), ["runtime.json"]);
    assert.match(readFileSync(filePath, "utf8"), /\n$/u);
  });
});

test("treats a marker from a build without the beat as no proof of life", () => {
  withMarkerDirectory((filePath) => {
    writeFileSync(filePath, `${JSON.stringify({ pid: 4242, startedAt: 1_000 })}\n`, "utf8");
    const marker = readRuntimeMarker(filePath);

    assert.deepEqual(marker, { pid: 4242, startedAt: 1_000, heartbeatAt: 1_000 });
    // Its newest possible stamp is the start, so it ages out like any other.
    assert.equal(isMarkerFresh(marker!, 1_000 + RUNTIME_MARKER_STALE_MS + 1), false);
  });
});

test("rejects a marker that names no usable process", () => {
  withMarkerDirectory((filePath) => {
    assert.equal(readRuntimeMarker(filePath), null);
    writeFileSync(filePath, "{ not json", "utf8");
    assert.equal(readRuntimeMarker(filePath), null);
    writeFileSync(filePath, JSON.stringify({ pid: 0, startedAt: 1, heartbeatAt: 1 }), "utf8");
    assert.equal(readRuntimeMarker(filePath), null);
    writeFileSync(filePath, JSON.stringify({ pid: 1.5, startedAt: 1, heartbeatAt: 1 }), "utf8");
    assert.equal(readRuntimeMarker(filePath), null);
    writeFileSync(filePath, JSON.stringify([1, 2]), "utf8");
    assert.equal(readRuntimeMarker(filePath), null);
  });
});

test("ages a marker out by its beat, and forgives a clock that jumped back", () => {
  const marker = { pid: 4242, startedAt: 0, heartbeatAt: 600_000 };

  assert.equal(isMarkerFresh(marker, 600_000 + RUNTIME_MARKER_STALE_MS), true);
  assert.equal(isMarkerFresh(marker, 600_000 + RUNTIME_MARKER_STALE_MS + 1), false);
  // Two missed beats are a busy machine, not a dead notch.
  assert.equal(isMarkerFresh(marker, 600_000 + 2 * RUNTIME_MARKER_HEARTBEAT_MS), true);
  assert.equal(isMarkerFresh(marker, 500_000), true);
});

test("counts a pid it may not signal as alive", () => {
  const denied = Object.assign(new Error("EPERM"), { code: "EPERM" });
  const gone = Object.assign(new Error("ESRCH"), { code: "ESRCH" });

  assert.equal(isProcessAlive(process.pid, () => {}), true);
  assert.equal(isProcessAlive(4242, () => { throw denied; }), true);
  assert.equal(isProcessAlive(4242, () => { throw gone; }), false);
});

test("keeps the launcher hook reading the beat, on the same clock as the app", async () => {
  const root = path.resolve(__dirname, "..", "..");
  const [hook, main] = await Promise.all([
    readFile(path.join(root, "scripts", "ensure-notch-running.mjs"), "utf8"),
    readFile(path.join(root, "dist", "src", "main", "main.js"), "utf8"),
  ]);

  // A pid outlives the notch that owned it — Windows hands it to a stranger —
  // so the hook has to age the marker out instead of trusting the number.
  assert.match(hook, /const STALE_MS = ([\d_]+);/u);
  const hookStaleMs = Number(/const STALE_MS = ([\d_]+);/u.exec(hook)![1]!.replaceAll("_", ""));
  assert.equal(hookStaleMs, RUNTIME_MARKER_STALE_MS);
  assert.match(hook, /Date\.now\(\) - beat > STALE_MS/u);
  assert.match(hook, /process\.kill\(pid, 0\)/u);

  // A single write at start-up cannot stay true: the app has to keep beating it
  // and clear it on the way out.
  assert.match(main, /startMarkerHeartbeat\(Date\.now\(\)\)/u);
  assert.match(main, /setInterval\(\(\) => writeMarkerBeat\(startedAt\), (?:\w+\.)?RUNTIME_MARKER_HEARTBEAT_MS\)/u);
  assert.match(main, /markerHeartbeat\.unref\(\)/u);
  assert.match(main, /stopMarkerHeartbeat\(\);\s*\(0, \w+\.clearRuntimeMarker\)/u);
});
