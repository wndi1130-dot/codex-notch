import assert from "node:assert/strict";
import test from "node:test";
import { nextRateBand, shouldAnnounceBand, type RateBand } from "../src/main/notifier";

function walk(percentages: number[], start: RateBand = "normal"): RateBand[] {
  const bands: RateBand[] = [];
  let band = start;
  for (const percent of percentages) {
    band = nextRateBand(band, percent);
    bands.push(band);
  }
  return bands;
}

function announcements(percentages: number[], start: RateBand = "normal"): string[] {
  const fired: string[] = [];
  let band = start;
  for (const percent of percentages) {
    const next = nextRateBand(band, percent);
    if (shouldAnnounceBand(band, next)) fired.push(next);
    band = next;
  }
  return fired;
}

test("holds a band until the value clears its rearm threshold", () => {
  assert.deepEqual(walk([19, 21, 25, 27]), ["low", "low", "low", "low"]);
  assert.deepEqual(walk([19, 28]), ["low", "normal"]);
  assert.deepEqual(walk([9, 11, 15]), ["critical", "critical", "critical"]);
  assert.deepEqual(walk([9, 16]), ["critical", "low"]);
  assert.deepEqual(walk([95, 80, 71]), ["refilled", "refilled", "refilled"]);
  assert.deepEqual(walk([95, 70]), ["refilled", "normal"]);
});

test("announces a threshold once and never twice in the same tick", () => {
  assert.deepEqual(announcements([60, 5]), ["critical"]);
  assert.deepEqual(announcements([60, 18, 5]), ["low", "critical"]);
  assert.deepEqual(announcements([19, 21, 25, 19, 20]), ["low"]);
});

test("keeps recovery quiet but reports a refill", () => {
  assert.deepEqual(announcements([5, 18, 30]), ["critical"]);
  assert.deepEqual(announcements([5, 95]), ["critical", "refilled"]);
  assert.deepEqual(announcements([60, 95]), ["refilled"]);
});

test("seeds from the first observation without treating it as a change", () => {
  assert.equal(nextRateBand("normal", 95), "refilled");
  assert.equal(shouldAnnounceBand("refilled", "refilled"), false);
  assert.deepEqual(announcements([95, 60], "refilled"), []);
});
