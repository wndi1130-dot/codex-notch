import assert from "node:assert/strict";
import test from "node:test";
import {
  NotchNotifier,
  nextRateBand,
  shouldAnnounceBand,
  type NotifierToast,
  type RateBand,
} from "../src/main/notifier";
import { EMPTY_DIFF, emptySnapshot } from "../src/shared/contracts";
import type {
  AgentVendor,
  AttentionRequest,
  NotchSnapshot,
  RateLimitView,
  SessionProgress,
} from "../src/shared/contracts";

const T0 = 1_700_000_000_000;
const MINUTE = 60_000;
const WEEK_MINUTES = 7 * 24 * 60;

function collector(): { notifier: NotchNotifier; toasts: NotifierToast[] } {
  const toasts: NotifierToast[] = [];
  const notifier = new NotchNotifier(() => {}, {
    statePath: null,
    present: (toast) => toasts.push(toast),
  });
  return { notifier, toasts };
}

function rate(id: string, remainingPercent: number): RateLimitView {
  return {
    id,
    label: id,
    usedPercent: 100 - remainingPercent,
    remainingPercent,
    resetsAt: null,
    windowMinutes: WEEK_MINUTES,
  };
}

function session(overrides: Partial<SessionProgress> = {}): SessionProgress {
  return {
    threadId: "thread-1",
    title: "노치 알림",
    cwdLabel: "codex-notch",
    mode: "working",
    phase: "작업 중",
    detail: "",
    model: null,
    effort: null,
    startedAt: T0,
    updatedAt: T0,
    completedAt: null,
    plan: [],
    diff: { ...EMPTY_DIFF },
    artifacts: [],
    attention: null,
    origin: "desktop",
    parentThreadId: null,
    access: "direct",
    openThreadId: null,
    subagents: [],
    timeline: [],
    contextUsed: null,
    tokensUsed: null,
    stalledSince: null,
    ...overrides,
  };
}

function snapshot(vendor: AgentVendor, overrides: Partial<NotchSnapshot> = {}): NotchSnapshot {
  return { ...emptySnapshot(vendor), present: true, connected: true, updatedAt: T0, ...overrides };
}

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

test("keeps each agent's bands apart even when the two limit ids collide", () => {
  const { notifier, toasts } = collector();
  notifier.handle(snapshot("codex", { rateLimits: [rate("weekly", 60)] }), T0);
  notifier.handle(snapshot("claude", { rateLimits: [rate("weekly", 60)] }), T0);
  notifier.handle(snapshot("codex", { rateLimits: [rate("weekly", 18)] }), T0 + MINUTE);
  // Without a vendor in the key this second warning would look like a repeat of
  // the first and never reach the user.
  notifier.handle(snapshot("claude", { rateLimits: [rate("weekly", 18)] }), T0 + 2 * MINUTE);

  assert.deepEqual(
    toasts.map((toast) => toast.title),
    ["Codex 주간 한도 20% 남음", "Claude 주간 한도 20% 남음"],
  );
});

test("reports a silent session once and rearms it when the work resumes", () => {
  const { notifier, toasts } = collector();
  notifier.handle(snapshot("claude", { sessions: [session()] }), T0);
  notifier.handle(snapshot("claude", { sessions: [session({ stalledSince: T0 })] }), T0 + 4 * MINUTE);
  assert.equal(toasts.length, 0);

  notifier.handle(snapshot("claude", { sessions: [session({ stalledSince: T0 })] }), T0 + 6 * MINUTE);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0]?.title, "Claude · 조용한 세션");
  assert.match(toasts[0]?.body ?? "", /Claude 세션이 6분째 조용합니다\./);
  // Only the silence is observed, so the wording may not claim an approval is
  // pending.
  assert.doesNotMatch(toasts[0]?.body ?? "", /승인|대기/);

  notifier.handle(snapshot("claude", { sessions: [session({ stalledSince: T0 })] }), T0 + 9 * MINUTE);
  assert.equal(toasts.length, 1);

  notifier.handle(snapshot("claude", { sessions: [session()] }), T0 + 10 * MINUTE);
  notifier.handle(
    snapshot("claude", { sessions: [session({ stalledSince: T0 + 11 * MINUTE })] }),
    T0 + 17 * MINUTE,
  );
  assert.equal(toasts.length, 2);
});

test("lets an attention request speak instead of the silence notice", () => {
  const { notifier, toasts } = collector();
  const attention: AttentionRequest = {
    id: "call-1",
    threadId: "thread-1",
    kind: "commandApproval",
    label: "명령 승인 필요",
    detail: "npm install",
    createdAt: T0 + 6 * MINUTE,
    openThreadId: null,
  };
  notifier.handle(snapshot("codex", { sessions: [session()] }), T0);
  notifier.handle(
    snapshot("codex", { attention, sessions: [session({ stalledSince: T0, attention })] }),
    T0 + 6 * MINUTE,
  );

  assert.deepEqual(
    toasts.map((toast) => toast.title),
    ["Codex · 명령 승인 필요"],
  );
});

test("mutes toasts while quiet without replaying the band it passed", () => {
  const { notifier, toasts } = collector();
  notifier.setQuietUntil(T0 + 30 * MINUTE);
  notifier.handle(snapshot("codex", { rateLimits: [rate("weekly", 60)] }), T0);
  notifier.handle(snapshot("codex", { rateLimits: [rate("weekly", 18)] }), T0 + MINUTE);
  notifier.handle(
    snapshot("codex", { rateLimits: [rate("weekly", 18)], sessions: [session({ stalledSince: T0 })] }),
    T0 + 6 * MINUTE,
  );
  assert.equal(toasts.length, 0);

  // The mute lapses on its own. The band crossed while muted was still tracked,
  // so it is not announced late — only a further escalation is.
  notifier.handle(snapshot("codex", { rateLimits: [rate("weekly", 18)] }), T0 + 31 * MINUTE);
  assert.equal(toasts.length, 0);
  notifier.handle(snapshot("codex", { rateLimits: [rate("weekly", 9)] }), T0 + 32 * MINUTE);
  assert.deepEqual(
    toasts.map((toast) => toast.title),
    ["Codex 주간 한도 10% 남음"],
  );
});
