import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  parseAppServerRateLimitRead,
  parseAppServerRateLimits,
} from "../src/main/codex/app-server-client";
import {
  activeRateLimits,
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

test("keeps every bucket and the hashed account of a full read, and flags a reached limit", () => {
  const read = parseAppServerRateLimitRead({
    accountId: "account-123",
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex",
        limitName: null,
        primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1_789_805_566 },
        secondary: null,
        rateLimitReachedType: "rate_limit_reached",
      },
      codex_bengalfox: {
        limitId: "codex_bengalfox",
        limitName: "GPT-5.3-Codex-Spark",
        primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1_789_700_000 },
        secondary: { usedPercent: 0, windowDurationMins: 10_080, resetsAt: 1_789_800_000 },
      },
    },
  }, 42);

  assert.equal(read.accountKey, createHash("sha256").update("account-123").digest("hex"));
  assert.equal(read.observedAt, 42);
  assert.deepEqual(read.rateLimits.map((rate) => rate.label), [
    "Codex · weekly",
    "GPT-5.3-Codex-Spark · session",
    "GPT-5.3-Codex-Spark · weekly",
  ]);
  assert.equal(read.rateLimits[0]?.reached, true);
  assert.equal(read.rateLimits[1]?.reached, undefined);
  assert.equal(parseAppServerRateLimitRead({ rateLimits: null }).accountKey, null);
});

test("drops only windows that have reset, and undated windows once they are old", () => {
  const now = 1_800_000_000_000;
  const weekly: RateLimitView = {
    id: "codex:weekly",
    label: "Codex · weekly",
    usedPercent: 37,
    remainingPercent: 63,
    resetsAt: now + 60_000,
    windowMinutes: 10_080,
  };
  const undated: RateLimitView = { ...weekly, id: "codex:session", resetsAt: null, windowMinutes: 300 };

  assert.deepEqual(activeRateLimits([weekly, undated], now, now).map((rate) => rate.id), [
    "codex:weekly",
    "codex:session",
  ]);
  assert.deepEqual(activeRateLimits([weekly, undated], now - 11 * 60_000, now + 60_000), []);
});
