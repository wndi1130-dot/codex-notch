import assert from "node:assert/strict";
import test from "node:test";
import { parseAppServerRateLimits } from "../src/main/codex/app-server-client";
import {
  resolveStableRateLimits,
  selectRateLimitsForModel,
} from "../src/main/codex/codex-service";
import type { RateLimitView } from "../src/shared/contracts";

test("parses App Server multi-bucket rate limits and normalizes reset seconds", () => {
  const parsed = parseAppServerRateLimits({
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex",
        limitName: null,
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_730_947_200 },
        secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: 1_730_995_200 },
      },
    },
  });

  assert.deepEqual(parsed.map((rate) => rate.label), ["Codex · session", "Codex · weekly"]);
  assert.deepEqual(parsed.map((rate) => rate.remainingPercent), [75, 60]);
  assert.equal(parsed[0]?.resetsAt, 1_730_947_200_000);
});

test("accepts the compact rate-limit update notification shape", () => {
  const parsed = parseAppServerRateLimits({
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 31, windowDurationMins: 15, resetsAt: 1_730_948_100 },
    },
  });

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.remainingPercent, 69);
});

test("rejects an explicitly different model bucket while retaining generic Codex rates", () => {
  const rate = (id: string, label: string): RateLimitView => ({
    id,
    label,
    usedPercent: 10,
    remainingPercent: 90,
    resetsAt: null,
    windowMinutes: 10_080,
  });
  const rates = [
    rate("spark", "GPT-5.3-Codex-Spark · weekly"),
    rate("generic", "Codex · weekly"),
  ];

  assert.deepEqual(
    selectRateLimitsForModel(rates, "gpt-5.6-sol").map((entry) => entry.id),
    ["generic"],
  );
  assert.deepEqual(selectRateLimitsForModel([rates[0]!], "gpt-5.6-sol"), []);
  assert.deepEqual(
    selectRateLimitsForModel([rates[0]!], "gpt-5.3-codex-spark").map((entry) => entry.id),
    ["spark"],
  );
});

test("retains the last compatible weekly value until its reset when fresh sources disappear", () => {
  const now = 1_800_000_000_000;
  const cached: RateLimitView = {
    id: "codex:weekly",
    label: "Codex · weekly",
    usedPercent: 37,
    remainingPercent: 63,
    resetsAt: now + 6 * 24 * 60 * 60_000,
    windowMinutes: 10_080,
  };
  const mismatched: RateLimitView = {
    ...cached,
    id: "codex_bengalfox:primary",
    label: "GPT-5.3-Codex-Spark · weekly",
    usedPercent: 0,
    remainingPercent: 100,
  };

  const resolved = resolveStableRateLimits([
    { rateLimits: [mismatched], observedAt: now },
    { rateLimits: [], observedAt: now },
    { rateLimits: [cached], observedAt: now - 60 * 60_000 },
  ], "gpt-5.6-sol", now);

  assert.deepEqual(resolved.map((rate) => rate.remainingPercent), [63]);
  assert.deepEqual(
    resolveStableRateLimits([
      { rateLimits: [cached], observedAt: now - 60 * 60_000 },
    ], "gpt-5.6-sol", cached.resetsAt!),
    [],
  );
});
