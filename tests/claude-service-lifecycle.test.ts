import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ClaudeService } from "../src/main/claude/claude-service";
import { ClaudeSessionStore } from "../src/main/claude/claude-session-store";
import { ClaudeUsageReader } from "../src/main/claude/claude-usage";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// A failed assertion skips the in-test stop(), and a running store keeps the
// file's process alive, which used to hang the whole `npm test` run.
const running: ClaudeService[] = [];
test.afterEach(() => {
  for (const service of running.splice(0)) service.stop();
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "notch-claude-lifecycle-"));
  const sessions = path.join(root, "sessions");
  await mkdir(sessions, { recursive: true });
  return { root, sessions };
}

async function registry(sessions: string, pid: number): Promise<void> {
  await writeFile(path.join(sessions, `${pid}.json`), JSON.stringify({
    pid,
    sessionId: `session-${pid}`,
    cwd: "C:/work/notch-lifecycle",
    startedAt: Date.now(),
    version: "test",
    entrypoint: "claude-code",
    name: "claude-test",
  }), "utf8");
}

test("does not spawn Claude usage probes while no live Claude registry session exists", async () => {
  const f = await fixture();
  let calls = 0;
  try {
    const store = new ClaudeSessionStore({ home: f.root, isProcessAlive: () => false });
    const usage = new ClaudeUsageReader({ run: async () => { calls += 1; return ""; } });
    const service = new ClaudeService(store, usage, { usagePollIntervalMs: 20, storePollIntervalMs: 10 });
    running.push(service);
    service.start();
    await wait(90);
    service.stop();
    assert.equal(calls, 0);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("starts usage probing only for a live Claude registry and stops scheduling after it disappears", async () => {
  const f = await fixture();
  const alive = new Set<number>();
  let calls = 0;
  try {
    await registry(f.sessions, 4_242);
    const store = new ClaudeSessionStore({ home: f.root, isProcessAlive: (pid) => alive.has(pid) });
    const usage = new ClaudeUsageReader({ run: async () => { calls += 1; return ""; } });
    const service = new ClaudeService(store, usage, { usagePollIntervalMs: 20, storePollIntervalMs: 10 });
    running.push(service);
    service.start();

    await wait(35);
    assert.equal(calls, 0);

    alive.add(4_242);
    await store.poll();
    await wait(70);
    assert.ok(calls >= 1, "a live Claude registry should enable probing");

    alive.clear();
    await store.poll();
    await wait(35);
    const afterExit = calls;
    await wait(70);
    service.stop();
    assert.equal(calls, afterExit, "no new probe should start after the last live registry disappears");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("probes usage on the slow cadence while folded and catches up when unfolded", async () => {
  const f = await fixture();
  let calls = 0;
  try {
    await registry(f.sessions, 4_343);
    const store = new ClaudeSessionStore({ home: f.root, isProcessAlive: () => true });
    const usage = new ClaudeUsageReader({ run: async () => { calls += 1; return ""; } });
    const service = new ClaudeService(store, usage, {
      usagePollIntervalMs: 20,
      foldedUsagePollIntervalMs: 10_000,
      storePollIntervalMs: 10,
    });
    service.setFolded(true);
    running.push(service);
    service.start();
    await store.poll();
    await wait(120);
    assert.equal(calls, 1, "folded: only the first probe should run within the slow interval");

    service.setFolded(false);
    assert.equal(calls, 2, "unfolding after a stale probe should refresh at once");
    await wait(70);
    service.stop();
    assert.ok(calls >= 3, "unfolded: the normal cadence should resume");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
