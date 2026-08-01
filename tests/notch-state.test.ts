import assert from "node:assert/strict";
import test from "node:test";
import { buildNotchState, notchStateSignature } from "../src/main/notch-state";
import type { AgentVendor, NotchSnapshot } from "../src/shared/contracts";
import { emptySnapshot } from "../src/shared/contracts";

function agent(vendor: AgentVendor, present = true): NotchSnapshot {
  return { ...emptySnapshot(vendor), present };
}

function registry(...agents: NotchSnapshot[]): Map<AgentVendor, NotchSnapshot> {
  return new Map(agents.map((snapshot) => [snapshot.vendor, snapshot]));
}

test("lists present agents in a fixed vendor order and hides absent ones", () => {
  const state = buildNotchState(registry(agent("claude"), agent("codex")), null, 10);

  assert.deepEqual(state.agents.map((entry) => entry.vendor), ["codex", "claude"]);
  assert.equal(state.updatedAt, 10);
  assert.deepEqual(
    buildNotchState(registry(agent("codex"), agent("claude", false)), null, 10)
      .agents.map((entry) => entry.vendor),
    ["codex"],
  );
  assert.deepEqual(buildNotchState(registry(agent("codex", false)), null, 10).agents, []);
});

test("forces focus onto the only present agent whatever the user picked", () => {
  const single = registry(agent("codex"), agent("claude", false));

  assert.equal(buildNotchState(single, null, 0).focused, "codex");
  assert.equal(buildNotchState(single, "claude", 0).focused, "codex");
  assert.equal(buildNotchState(single, "codex", 0).focused, "codex");
});

test("leaves two present agents on the hub until the user picks one", () => {
  const both = registry(agent("codex"), agent("claude"));

  assert.equal(buildNotchState(both, null, 0).focused, null);
  assert.equal(buildNotchState(both, "claude", 0).focused, "claude");
  assert.equal(buildNotchState(both, "codex", 0).focused, "codex");
});

test("falls back to the hub when the picked agent is gone", () => {
  const both = registry(agent("codex"), agent("claude"));
  const departed = registry(agent("codex"), agent("claude", false));

  assert.equal(buildNotchState(both, "claude", 0).focused, "claude");
  // One agent left, so the pick is not just dropped — focus is forced onto it.
  assert.equal(buildNotchState(departed, "claude", 0).focused, "codex");
  assert.equal(
    buildNotchState(registry(agent("codex", false), agent("claude", false)), "claude", 0).focused,
    null,
  );
});

test("holds the signature steady while only the rebuild stamp moves", () => {
  const base = buildNotchState(registry(agent("codex")), null, 1_000);
  const later = buildNotchState(
    registry({ ...agent("codex"), updatedAt: 9_999 }),
    null,
    9_999,
  );
  const ticking = buildNotchState(
    registry({ ...agent("codex"), elapsedMs: 5_000 }),
    null,
    1_000,
  );

  assert.equal(notchStateSignature(later), notchStateSignature(base));
  assert.notEqual(notchStateSignature(ticking), notchStateSignature(base));
  assert.notEqual(
    notchStateSignature(buildNotchState(registry(agent("codex"), agent("claude")), "codex", 0)),
    notchStateSignature(buildNotchState(registry(agent("codex"), agent("claude")), "claude", 0)),
  );
});
