import assert from "node:assert/strict";
import test from "node:test";
import { resolveSessionAccess, visibleSessions } from "../src/main/codex/codex-service";
import type { AttentionRequest, SessionProgress } from "../src/shared/contracts";

function session(
  threadId: string,
  origin: SessionProgress["origin"],
  parentThreadId: string | null = null,
  attention: AttentionRequest | null = null,
  overrides: Partial<SessionProgress> = {},
): SessionProgress {
  return {
    threadId,
    title: threadId,
    cwdLabel: "project",
    mode: "working",
    phase: "Working",
    detail: "Inspecting session access",
    model: null,
    effort: null,
    startedAt: 1,
    updatedAt: 2,
    completedAt: null,
    plan: [],
    diff: { added: 0, removed: 0, files: 0 },
    artifacts: [],
    attention,
    origin,
    parentThreadId,
    access: origin === "desktop" ? "direct" : "localOnly",
    openThreadId: origin === "desktop" ? threadId : null,
    subagents: [],
    timeline: [],
    contextUsed: null,
    tokensUsed: null,
    stalledSince: null,
    ...overrides,
  };
}

test("resolves direct, parent, and local-only session links without guessing", () => {
  const rootId = "019fa63b-1fc7-7de1-9a2a-c2319008dec9";
  const childId = "019fa68a-ee4f-73a2-afb2-35486aa2a567";
  const externalId = "019fa721-90da-78c2-9274-f2efa8cb69d6";
  const externalChildId = "019fa646-5968-7f91-8d16-a902d5b038fb";
  const attention: AttentionRequest = {
    id: "approval-1",
    threadId: childId,
    kind: "permission",
    label: "Permission required",
    detail: null,
    createdAt: 3,
  };

  const resolved = resolveSessionAccess([
    session(rootId, "desktop"),
    session(childId, "subagent", rootId, attention),
    session(externalId, "external"),
    session(externalChildId, "subagent", externalId),
  ]);
  const byId = new Map(resolved.map((item) => [item.threadId, item]));

  assert.equal(byId.get(rootId)?.access, "direct");
  assert.equal(byId.get(rootId)?.openThreadId, rootId);
  assert.equal(byId.get(childId)?.access, "parent");
  assert.equal(byId.get(childId)?.openThreadId, rootId);
  assert.equal(byId.get(childId)?.attention?.openThreadId, rootId);
  assert.equal(byId.get(externalId)?.access, "localOnly");
  assert.equal(byId.get(externalId)?.openThreadId, null);
  assert.equal(byId.get(externalChildId)?.access, "localOnly");
  assert.equal(byId.get(externalChildId)?.openThreadId, null);
});

test("shows only active or attention sessions", () => {
  const now = 1_900_000_000_000;
  const activeId = "019fa63b-1fc7-7de1-9a2a-c2319008dec9";
  const completedId = "019fa68a-ee4f-73a2-afb2-35486aa2a567";
  const localOnlyId = "019fa721-90da-78c2-9274-f2efa8cb69d6";
  const staleId = "019fa646-5968-7f91-8d16-a902d5b038fb";
  const resolved = resolveSessionAccess([
    session(activeId, "desktop", null, null, { updatedAt: now - 1_000 }),
    session(completedId, "desktop", null, null, {
      mode: "idle",
      phase: "Ready",
      detail: "Task complete",
      updatedAt: now - 5 * 60_000,
      completedAt: now - 5 * 60_000,
    }),
    session(localOnlyId, "external", null, null, {
      mode: "idle",
      updatedAt: now - 5 * 60_000,
      completedAt: now - 5 * 60_000,
    }),
    session(staleId, "desktop", null, null, {
      mode: "idle",
      updatedAt: now - 4 * 24 * 60 * 60_000,
      completedAt: now - 4 * 24 * 60 * 60_000,
    }),
  ]);

  const visible = visibleSessions(resolved, now);
  assert.deepEqual(visible.map((entry) => entry.threadId), [activeId]);
});

test("retires stale active sessions and long-expired attention requests", () => {
  const now = 1_900_000_000_000;
  const freshId = "019fa63b-1fc7-7de1-9a2a-c2319008dec9";
  const zombieId = "019fa68a-ee4f-73a2-afb2-35486aa2a567";
  const attentionId = "019fa721-90da-78c2-9274-f2efa8cb69d6";
  const abandonedId = "019fa646-5968-7f91-8d16-a902d5b038fb";
  const request = (threadId: string, createdAt: number): AttentionRequest => ({
    id: `approval-${threadId}`,
    threadId,
    kind: "permission",
    label: "Permission required",
    detail: null,
    createdAt,
  });

  const resolved = resolveSessionAccess([
    // A long single tool call can go 30 minutes without writing a record, so the
    // active cutoff has to stay well clear of a healthy but quiet session.
    session(freshId, "desktop", null, null, { updatedAt: now - 30 * 60_000 }),
    session(zombieId, "desktop", null, null, { updatedAt: now - 50 * 60_000 }),
    session(attentionId, "desktop", null, request(attentionId, now - 60 * 60_000), {
      mode: "idle",
      updatedAt: now - 60 * 60_000,
    }),
    session(abandonedId, "desktop", null, request(abandonedId, now - 25 * 60 * 60_000), {
      mode: "idle",
      updatedAt: now - 25 * 60 * 60_000,
    }),
  ]);

  const visible = visibleSessions(resolved, now);
  assert.deepEqual(visible.map((entry) => entry.threadId), [attentionId, freshId]);
});

test("keeps a subtask root beside a higher-priority active child", () => {
  const now = 1_900_000_000_000;
  const rootId = "019fa63b-1fc7-7de1-9a2a-c2319008dec9";
  const childId = "019fa68a-ee4f-73a2-afb2-35486aa2a567";
  const resolved = resolveSessionAccess([
    session(rootId, "desktop", null, null, {
      mode: "idle",
      phase: "Ready",
      updatedAt: now - 4 * 24 * 60 * 60_000,
      completedAt: null,
    }),
    session(childId, "subagent", rootId, null, {
      mode: "working",
      updatedAt: now - 1_000,
    }),
  ]);

  const visible = visibleSessions(resolved, now);
  assert.deepEqual(visible.map((entry) => entry.threadId), [childId, rootId]);
  assert.equal(visible[0]?.openThreadId, rootId);
});
