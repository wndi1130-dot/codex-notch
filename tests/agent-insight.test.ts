import assert from "node:assert/strict";
import test from "node:test";
import {
  appendRateObservation,
  attributeUsage,
  detectStall,
  projectExhaustion,
  RATE_HISTORY_LIMIT,
  RATE_SAMPLE_INTERVAL_MS,
  STALL_THRESHOLD_MS,
  type RateObservation,
} from "../src/main/agent-insight";

const baseTime = Date.parse("2026-08-01T04:00:00.000Z");
const MINUTE = 60_000;

function readings(points: Array<[minutes: number, remaining: number]>): RateObservation[] {
  return points.map(([minutes, remaining]) => ({
    observedAt: baseTime + minutes * MINUTE,
    remainingPercent: remaining,
  }));
}

test("refuses to project without two readings spread over the minimum span", () => {
  assert.equal(projectExhaustion([], baseTime), null);
  assert.equal(projectExhaustion(readings([[0, 80]]), baseTime), null);
  // Two readings four minutes apart: a 1% step here would claim exhaustion today.
  assert.equal(projectExhaustion(readings([[0, 80], [4, 79]]), baseTime + 4 * MINUTE), null);
  // The same drop, once the span is long enough to mean something.
  assert.notEqual(projectExhaustion(readings([[0, 80], [12, 79]]), baseTime + 12 * MINUTE), null);
});

test("returns null when nothing is being consumed or the bucket refilled", () => {
  const flat = readings([[0, 60], [15, 60], [30, 60]]);
  assert.equal(projectExhaustion(flat, baseTime + 30 * MINUTE), null);

  const refilled = readings([[0, 20], [15, 45], [30, 70]]);
  assert.equal(projectExhaustion(refilled, baseTime + 30 * MINUTE), null);

  const empty = readings([[0, 5], [15, 2], [30, 0]]);
  assert.equal(projectExhaustion(empty, baseTime + 30 * MINUTE), null);
});

test("projects a plausible epoch from a steady drain", () => {
  // 0.5% per minute, last reading 85% left: 170 minutes of runway from there.
  const history = readings([[0, 100], [10, 95], [20, 90], [30, 85]]);
  const now = baseTime + 30 * MINUTE;
  const projected = projectExhaustion(history, now);

  assert.equal(projected, baseTime + 200 * MINUTE);
  assert.ok(projected !== null && projected > now);
});

test("drops the projection when the window resets before the bucket empties", () => {
  const history = readings([[0, 100], [10, 95], [20, 90], [30, 85]]);
  const now = baseTime + 30 * MINUTE;

  assert.equal(projectExhaustion(history, now, baseTime + 60 * MINUTE), null);
  assert.equal(projectExhaustion(history, now, baseTime + 600 * MINUTE), baseTime + 200 * MINUTE);
});

test("keeps the observation ring bounded, spaced, and reset by a refill", () => {
  let history: RateObservation[] = [];
  for (let index = 0; index < RATE_HISTORY_LIMIT + 10; index += 1) {
    history = appendRateObservation(history, {
      observedAt: baseTime + index * RATE_SAMPLE_INTERVAL_MS,
      remainingPercent: 100 - index,
    });
  }
  assert.equal(history.length, RATE_HISTORY_LIMIT);
  assert.equal(history[history.length - 1]?.remainingPercent, 100 - (RATE_HISTORY_LIMIT + 9));

  // A reading inside the sampling interval is dropped, reference and all.
  const last = history[history.length - 1]!;
  const tooSoon = appendRateObservation(history, {
    observedAt: last.observedAt + 30_000,
    remainingPercent: last.remainingPercent - 1,
  });
  assert.equal(tooSoon, history);

  // A refill belongs to a new window, so the old readings are discarded.
  const refilled = appendRateObservation(history, {
    observedAt: last.observedAt + RATE_SAMPLE_INTERVAL_MS,
    remainingPercent: 100,
  });
  assert.equal(refilled.length, 1);
  assert.equal(refilled[0]?.remainingPercent, 100);
});

test("flags a silent tool call only past the threshold and only while unsettled", () => {
  const at = baseTime;
  assert.equal(detectStall({ at, awaitingTool: true, settled: false }, at + STALL_THRESHOLD_MS - 1), null);
  assert.equal(detectStall({ at, awaitingTool: true, settled: false }, at + STALL_THRESHOLD_MS), at);
  assert.equal(detectStall({ at, awaitingTool: true, settled: false }, at + 60 * MINUTE), at);
  // The last record was not a tool call, so silence means the turn simply ended.
  assert.equal(detectStall({ at, awaitingTool: false, settled: false }, at + 60 * MINUTE), null);
  // A finished session is quiet on purpose.
  assert.equal(detectStall({ at, awaitingTool: true, settled: true }, at + 60 * MINUTE), null);
  assert.equal(detectStall(null, at + 60 * MINUTE), null);
});

test("groups spend by label, sorts it, caps it, and folds the tail into 기타", () => {
  const slices = attributeUsage(
    [
      { label: "Explore", tokens: 100 },
      { label: "본작업", tokens: 500 },
      { label: "Explore", tokens: 200 },
      { label: "Plan", tokens: 120 },
      { label: "statusline-setup", tokens: 60 },
      { label: "무시", tokens: 0 },
      { label: "   ", tokens: 999 },
    ],
    2,
  );

  assert.deepEqual(
    slices.map((slice) => [slice.label, slice.tokens]),
    [["본작업", 500], ["Explore", 300], ["기타", 180]],
  );
  const shareSum = slices.reduce((sum, slice) => sum + slice.share, 0);
  assert.ok(Math.abs(shareSum - 1) < 1e-9);
  assert.ok(Math.abs((slices[0]?.share ?? 0) - 500 / 980) < 1e-9);

  // Nothing to fold when everything fits inside the limit.
  const short = attributeUsage([{ label: "본작업", tokens: 10 }], 6);
  assert.deepEqual(short.map((slice) => slice.label), ["본작업"]);
  assert.equal(short[0]?.share, 1);

  assert.deepEqual(attributeUsage([], 6), []);
  assert.deepEqual(attributeUsage([{ label: "본작업", tokens: 0 }], 6), []);
});
