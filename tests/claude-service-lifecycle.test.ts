import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ClaudeService, type CachedClaudeUsage } from "../src/main/claude/claude-service";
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

function weeklyPanel(usedPercent: number): string {
  const reset = new Date(Date.now() + 2 * 24 * 60 * 60_000);
  const month = reset.toLocaleString("en-US", { month: "short" });
  return `Current week (all models): ${usedPercent}% used · resets ${month} ${reset.getDate()}, 6am (Asia/Seoul)
`;
}

test("shows the cached Claude figure, dimmed, before the first probe lands", async () => {
  const store = new ClaudeSessionStore({ home: os.tmpdir(), isProcessAlive: () => false });
  const cached: CachedClaudeUsage = {
    observedAt: Date.now() - 60_000,
    rateLimits: [{
      id: "claude:weekly:all-models",
      label: "Claude · all models",
      usedPercent: 25,
      remainingPercent: 75,
      resetsAt: Date.now() + 86_400_000,
      windowMinutes: 10_080,
    }],
  };
  const service = new ClaudeService(store, new ClaudeUsageReader({ run: async () => "" }), {
    usageCache: { load: () => cached, save: () => {} },
  });
  running.push(service);
  service.start();
  await store.poll();
  assert.deepEqual(service.snapshot().rateLimits.map((rate) => rate.remainingPercent), [75]);
  assert.equal(service.snapshot().usageStatus?.state, "cached");
});

test("saves a good probe and keeps it, dimmed, when a later probe comes back empty", async () => {
  const f = await fixture();
  let calls = 0;
  const saved: CachedClaudeUsage[] = [];
  try {
    await registry(f.sessions, 4_444);
    const store = new ClaudeSessionStore({ home: f.root, isProcessAlive: () => true });
    const usage = new ClaudeUsageReader({
      run: async () => {
        calls += 1;
        return calls === 1 ? weeklyPanel(20) : "";
      },
    });
    const service = new ClaudeService(store, usage, {
      usagePollIntervalMs: 20,
      storePollIntervalMs: 10,
      usageCache: { load: () => null, save: (value) => saved.push(value) },
    });
    running.push(service);
    service.start();
    await store.poll();
    for (let i = 0; i < 100 && calls < 3; i += 1) await wait(20);

    assert.ok(calls >= 2, "a second probe ran");
    assert.equal(saved.length, 1, "only the good probe is cached");
    assert.deepEqual(service.snapshot().rateLimits.map((rate) => rate.remainingPercent), [80]);
    assert.equal(service.snapshot().usageStatus?.state, "cached");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("retries once soon after an empty probe instead of waiting a whole interval", async () => {
  const f = await fixture();
  let calls = 0;
  const lines: string[] = [];
  try {
    await registry(f.sessions, 4_343);
    const store = new ClaudeSessionStore({ home: f.root, isProcessAlive: () => true });
    const usage = new ClaudeUsageReader({ command: "claude", run: async () => { calls += 1; return ""; }, log: (line) => lines.push(line) });
    const service = new ClaudeService(store, usage, {
      usagePollIntervalMs: 60_000,
      storePollIntervalMs: 10,
      usageRetryMs: 40,
    });
    running.push(service);
    service.start();
    for (let i = 0; i < 100 && calls < 2; i += 1) await wait(20);
    assert.equal(calls, 2);
    // The retry that also fails does not chain another one.
    await wait(150);
    service.stop();
    assert.equal(calls, 2);
    assert.match(lines[0] ?? "", /^probe \d+ms empty-parse stdout=0 cmd=claude$/u);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
