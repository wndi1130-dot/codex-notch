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
    accountKey: "account-a",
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
    readAccount: () => "account-a",
  });
  running.push(service);
  service.start();
  await store.poll();
  assert.deepEqual(service.snapshot().rateLimits.map((rate) => rate.remainingPercent), [75]);
  assert.equal(service.snapshot().usageStatus?.state, "cached");
});

test("never shows a cache written for a different Claude login", async () => {
  const store = new ClaudeSessionStore({ home: os.tmpdir(), isProcessAlive: () => false });
  const cached: CachedClaudeUsage = {
    accountKey: "account-previous",
    observedAt: Date.now() - 60_000,
    rateLimits: [{
      id: "claude:weekly:all-models",
      label: "Claude · all models",
      usedPercent: 99,
      remainingPercent: 1,
      resetsAt: Date.now() + 86_400_000,
      windowMinutes: 10_080,
    }],
  };
  const service = new ClaudeService(store, new ClaudeUsageReader({ run: async () => "" }), {
    usageCache: { load: () => cached, save: () => {} },
    readAccount: () => "account-current",
  });
  running.push(service);
  service.start();
  await store.poll();
  // The previous login's 1% must not read as this login's quota.
  assert.deepEqual(service.snapshot().rateLimits, []);
  assert.notEqual(service.snapshot().usageStatus?.state, "cached");
});

/** A reader whose answer changes when `key` does, standing in for a login switch. */
function accountSwitch(key: { value: string }) {
  return () => key.value;
}

/** A probe that never answers, so the gauge can only show what it already had. */
const never = () => new Promise<string>(() => {});

test("clears the previous login's figure the moment the account changes", async () => {
  const f = await fixture();
  const key = { value: "account-a" };
  const lines: string[] = [];
  let calls = 0;
  try {
    await registry(f.sessions, 4_555);
    const store = new ClaudeSessionStore({ home: f.root, isProcessAlive: () => true });
    const usage = new ClaudeUsageReader({
      command: "claude",
      run: async () => {
        calls += 1;
        // Only the first login answers; the probe for the new one hangs, so
        // anything still on screen afterwards can only be the old number.
        return calls === 1 ? weeklyPanel(40) : never();
      },
    });
    const service = new ClaudeService(store, usage, {
      usagePollIntervalMs: 60_000,
      storePollIntervalMs: 10,
      readAccount: accountSwitch(key),
      usageLog: (line) => lines.push(line),
    });
    running.push(service);
    service.start();
    await store.poll();
    for (let i = 0; i < 100 && service.snapshot().rateLimits.length === 0; i += 1) await wait(20);
    assert.deepEqual(service.snapshot().rateLimits.map((rate) => rate.remainingPercent), [60]);

    key.value = "account-b";
    // The switch is noticed by the poll ticker, not by the next 60s probe.
    for (let i = 0; i < 300 && service.snapshot().rateLimits.length > 0; i += 1) await wait(20);
    assert.deepEqual(service.snapshot().rateLimits, [], "the old login's number must not survive the switch");
    await wait(60);
    assert.deepEqual(service.snapshot().rateLimits, [], "and it must not come back");
    assert.ok(lines.some((line) => /account changed/u.test(line)), "the switch is logged");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("drops a probe that finished after the account changed under it", async () => {
  const f = await fixture();
  const key = { value: "account-a" };
  const lines: string[] = [];
  let calls = 0;
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await registry(f.sessions, 4_666);
    const store = new ClaudeSessionStore({ home: f.root, isProcessAlive: () => true });
    const usage = new ClaudeUsageReader({
      command: "claude",
      run: async () => {
        calls += 1;
        if (calls > 1) return never();
        // The login changes while the CLI is still starting, which is the window
        // where the old figure used to be filed under the new account.
        key.value = "account-b";
        await gate;
        return weeklyPanel(80);
      },
    });
    const service = new ClaudeService(store, usage, {
      usagePollIntervalMs: 60_000,
      storePollIntervalMs: 10,
      readAccount: accountSwitch(key),
      usageLog: (line) => lines.push(line),
    });
    running.push(service);
    service.start();
    await store.poll();
    for (let i = 0; i < 100 && calls === 0; i += 1) await wait(10);
    release!();
    await wait(200);

    // The 80% panel was printed for a login the notch is no longer pointed at, so
    // it must not appear as this login's quota.
    assert.ok(
      !service.snapshot().rateLimits.some((rate) => rate.remainingPercent === 20),
      "a mid-probe switch must not publish the old panel under the new account",
    );
    assert.ok(calls >= 2, "the new account gets its own probe after the old one settles");
    assert.ok(lines.some((line) => /dropped/u.test(line)), "the discarded panel is logged");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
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
      readAccount: () => "account-a",
    });
    running.push(service);
    service.start();
    await store.poll();
    for (let i = 0; i < 100 && calls < 3; i += 1) await wait(20);

    assert.ok(calls >= 2, "a second probe ran");
    assert.equal(saved.length, 1, "only the good probe is cached");
    assert.equal(saved[0]?.accountKey, "account-a", "the cache records whose quota it holds");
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
