import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RateLimitCache } from "../src/main/codex/rate-limit-cache";
import type { RateLimitView } from "../src/shared/contracts";

test("atomically replaces and reloads the last known weekly rate with its account", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codex-notch-rate-cache-"));
  const filePath = path.join(directory, "rates.json");
  const cache = new RateLimitCache(filePath);
  const rate = (remainingPercent: number): RateLimitView => ({
    id: "codex:weekly",
    label: "Codex · weekly",
    usedPercent: 100 - remainingPercent,
    remainingPercent,
    resetsAt: 1_900_000_000_000,
    windowMinutes: 10_080,
  });

  try {
    assert.equal(cache.load(), null);
    cache.save({ accountKey: "a", observedAt: 100, rateLimits: [rate(63)] });
    cache.save({ accountKey: "a", observedAt: 200, rateLimits: [rate(62)] });
    assert.deepEqual(cache.load(), { accountKey: "a", observedAt: 200, rateLimits: [rate(62)] });
    cache.save({ accountKey: "", observedAt: 300, rateLimits: [rate(10)] });
    assert.equal(cache.load()?.observedAt, 200);

    // A version 1 file names no account, so it can never be shown.
    writeFileSync(filePath, JSON.stringify({ version: 1, observedAt: 100, rateLimits: [rate(63)] }));
    assert.equal(cache.load(), null);
    writeFileSync(filePath, "{not json");
    assert.equal(cache.load(), null);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
