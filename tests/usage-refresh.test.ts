import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import readline from "node:readline";
import test from "node:test";
import { AppServerClient, type UsageRead } from "../src/main/codex/app-server-client";
import { CodexService } from "../src/main/codex/codex-service";
import type { JsonlSessionStore } from "../src/main/codex/jsonl-session-store";
import type { CachedRateLimits, RateLimitCacheStore } from "../src/main/codex/rate-limit-cache";
import type { ArtifactCacheStore } from "../src/main/codex/artifact-cache";
import type { RateLimitView } from "../src/shared/contracts";

interface RpcMessage {
  id?: number;
  method?: string;
  params?: unknown;
}

const TWO_BUCKETS = {
  accountId: "account-a",
  rateLimitsByLimitId: {
    codex: {
      limitId: "codex",
      limitName: null,
      primary: { usedPercent: 98, windowDurationMins: 10_080, resetsAt: 4_000_000_000 },
      secondary: null,
    },
    codex_bengalfox: {
      limitId: "codex_bengalfox",
      limitName: "GPT-5.3-Codex-Spark",
      primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 4_000_000_000 },
      secondary: { usedPercent: 0, windowDurationMins: 10_080, resetsAt: 4_000_000_000 },
    },
  },
};

type Handler = (message: RpcMessage, child: FakeAppServer) => void;

class FakeAppServer extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  constructor(readonly received: RpcMessage[], handler: Handler) {
    super();
    readline.createInterface({ input: this.stdin }).on("line", (line) => {
      const message = JSON.parse(line) as RpcMessage;
      received.push(message);
      handler(message, this);
    });
  }

  reply(id: number | undefined, result: unknown): void {
    this.stdout.write(`${JSON.stringify({ id, result })}\n`);
  }

  fail(id: number | undefined, message: string): void {
    this.stdout.write(`${JSON.stringify({ id, error: { code: -1, message } })}\n`);
  }

  notify(method: string, params: unknown = {}): void {
    this.stdout.write(`${JSON.stringify({ method, params })}\n`);
  }

  kill(): boolean {
    this.killed = true;
    setImmediate(() => this.emit("close", null));
    return true;
  }
}

function harness(handler: Handler = defaultHandler) {
  const received: RpcMessage[] = [];
  const children: FakeAppServer[] = [];
  const client = new AppServerClient(
    () => {
      const child = new FakeAppServer(received, handler);
      children.push(child);
      return child as unknown as ChildProcessWithoutNullStreams;
    },
    async () => "codex",
  );
  const reads: UsageRead[] = [];
  const errors: Error[] = [];
  const transport: Error[] = [];
  client.on("rate-limits", (read: UsageRead) => reads.push(read));
  client.on("rate-limit-error", (error: Error) => errors.push(error));
  client.on("transport-error", (error: Error) => transport.push(error));
  const readCount = () => received.filter((message) => message.method === "account/rateLimits/read").length;
  return { client, received, children, reads, errors, transport, readCount };
}

function defaultHandler(message: RpcMessage, child: FakeAppServer): void {
  if (message.method === "initialize") child.reply(message.id, {});
  if (message.method === "model/list") child.reply(message.id, {
    data: [{
      id: "gpt-5.6-sol",
      displayName: "GPT-5.6-Sol",
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [{ reasoningEffort: "medium", description: null }],
    }],
  });
  if (message.method === "account/rateLimits/read") child.reply(message.id, TWO_BUCKETS);
  if (message.method === "thread/resume") child.reply(message.id, { thread: { id: "thread-1" } });
  if (message.method === "turn/start") child.reply(message.id, { turn: { id: "turn-1" } });
}

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

test("a sparse update never replaces the buckets; it triggers one full read", async () => {
  const { client, children, reads, readCount } = harness();
  client.startRateLimitTelemetry(60 * 60_000);
  await settle();
  assert.equal(reads.length, 1);
  assert.equal(reads[0]?.rateLimits.length, 3);

  // A Spark-only update: before the fix it replaced the generic weekly bucket.
  children[0]!.notify("account/rateLimits/updated", {
    rateLimits: { limitId: "codex_bengalfox", primary: { usedPercent: 5, windowDurationMins: 300 } },
  });
  await settle();
  assert.equal(reads.length, 1, "the sparse payload itself is not applied");
  assert.equal(readCount(), 1, "a signal right after a read waits for the gap");
  client.dispose();
});

test("a burst of refresh requests collapses to at most two reads with one in flight", async () => {
  const { client, readCount, reads } = harness();
  for (let index = 0; index < 100; index += 1) client.requestUsageRefresh("poll");
  await settle(60);
  assert.equal(readCount(), 2);
  assert.equal(reads.length, 2);
  for (let index = 0; index < 100; index += 1) client.requestUsageRefresh("rollout");
  await settle(60);
  assert.equal(readCount(), 2, "signals inside the gap are deferred, not read");
  client.dispose();
});

test("an answered error does not restart the App Server", async () => {
  const { client, children, errors, transport } = harness((message, child) => {
    if (message.method === "initialize") child.reply(message.id, {});
    if (message.method === "account/rateLimits/read") child.fail(message.id, "not logged in");
  });
  client.requestUsageRefresh("poll");
  await settle();
  assert.equal(children.length, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!.message, /not logged in/);
  assert.equal(transport.length, 0);
  client.dispose();
});

test("recycle replaces the child once, reads again, and reports no transport loss", async () => {
  const { client, children, readCount, transport, reads } = harness();
  client.requestUsageRefresh("initial");
  await settle();
  client.recycle();
  await settle();
  assert.equal(children.length, 2);
  assert.equal(children[0]!.killed, true);
  assert.equal(readCount(), 2);
  assert.equal(reads.length, 2);
  assert.equal(transport.length, 0);
  client.dispose();
});

test("idle suspend retires the child without permanently disposing the client", async () => {
  const { client, children } = harness();
  client.startRateLimitTelemetry(60 * 60_000);
  await settle();
  assert.equal(children.length, 1);
  assert.equal(client.suspend(), true);
  assert.equal(children[0]!.killed, true);

  await client.listModels();
  await settle();
  assert.equal(children.length, 2, "the same client can cold-start again after idle suspension");
  client.dispose();
});

test("idle suspend refuses to cut off an active Notch-started turn", async () => {
  const { client, children } = harness();
  await client.startInstruction({
    threadId: "thread-1",
    rolloutPath: "rollout.jsonl",
    text: "hi",
    model: "gpt-5.6-sol",
    effort: "medium",
  });
  assert.equal(client.suspend(), false);
  assert.equal(children[0]!.killed, false);
  children[0]!.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await settle();
  assert.equal(client.suspend(), true);
  client.dispose();
});

test("recycle during an in-flight read still reads the new child without the signal gap", async () => {
  let held: { id: number | undefined; child: FakeAppServer } | null = null;
  const { client, children, reads } = harness((message, child) => {
    if (message.method === "initialize") child.reply(message.id, {});
    if (message.method === "account/rateLimits/read") {
      if (!held && children.length === 1) held = { id: message.id, child };
      else child.reply(message.id, TWO_BUCKETS);
    }
  });
  client.requestUsageRefresh("initial");
  await settle();
  assert.ok(held);
  client.recycle();
  await settle();
  assert.equal(children.length, 2);
  assert.equal(reads.length, 1);
  client.dispose();
});

test("recycle waits for a turn this notch started, then restarts", async () => {
  const { client, children, readCount } = harness();
  await client.startInstruction({
    threadId: "thread-1",
    rolloutPath: "rollout.jsonl",
    text: "hi",
    model: "gpt-5.6-luna",
    effort: "low",
  });
  client.recycle();
  await settle();
  assert.equal(children.length, 1, "the running turn keeps its App Server");
  children[0]!.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await settle();
  assert.equal(children.length, 2);
  assert.equal(readCount(), 1);
  client.dispose();
});

// ── CodexService ───────────────────────────────────────────────────────────

class FakeStore extends EventEmitter {
  readonly root = "Z:/codex-notch-missing-root";
  entries: Array<{ session: never; rateLimits: RateLimitView[]; rateLimitsAt: number }> = [];

  snapshots() {
    return this.entries;
  }

  start(): void {}
  stop(): void {}
  controlTarget() {
    return null;
  }
}

function weekly(remainingPercent: number, id = "codex:primary"): RateLimitView {
  return {
    id,
    label: "Codex · weekly",
    usedPercent: 100 - remainingPercent,
    remainingPercent,
    resetsAt: Date.now() + 24 * 60 * 60_000,
    windowMinutes: 10_080,
  };
}

function serviceHarness(cached: CachedRateLimits | null = null, stamps: Array<string | null> = []) {
  const store = new FakeStore();
  const saved: CachedRateLimits[] = [];
  const rateCache: RateLimitCacheStore = { load: () => cached, save: (value) => saved.push(value) };
  const artifactCache: ArtifactCacheStore = { load: () => [], save: () => {} };
  let stamp = 0;
  const service = new CodexService(
    store as unknown as JsonlSessionStore,
    rateCache,
    artifactCache,
    async () => stamps[Math.min(stamp++, stamps.length - 1)] ?? null,
  );
  const rebuild = () => store.emit("change");
  return { service, store, saved, rebuild };
}

test("a cached value is hidden until a read names the same account", () => {
  const { service, rebuild } = serviceHarness({ accountKey: "a", observedAt: Date.now(), rateLimits: [weekly(2)] });
  rebuild();
  assert.deepEqual(service.snapshot().rateLimits, []);
  assert.equal(service.snapshot().usageStatus?.state, "checking");
});

test("switching accounts discards the previous account's numbers and cache", () => {
  const { service, saved } = serviceHarness({ accountKey: "a", observedAt: Date.now(), rateLimits: [weekly(2)] });
  service.setUsageRead({ accountKey: "b", rateLimits: [weekly(70)], observedAt: Date.now() });
  assert.deepEqual(service.snapshot().rateLimits.map((rate) => rate.remainingPercent), [70]);
  assert.equal(saved.at(-1)?.accountKey, "b");

  service.setUsageError("offline");
  assert.equal(service.snapshot().usageStatus?.state, "cached");
  assert.deepEqual(service.snapshot().rateLimits.map((rate) => rate.remainingPercent), [70]);
});

test("a logout after a login change shows no number instead of the old account's", () => {
  const { service } = serviceHarness();
  service.setUsageRead({ accountKey: "a", rateLimits: [weekly(40)], observedAt: Date.now() });
  service.setUsageChecking();
  assert.deepEqual(service.snapshot().rateLimits, []);
  service.setUsageError("not logged in");
  assert.equal(service.snapshot().usageStatus?.state, "unavailable");
  assert.deepEqual(service.snapshot().rateLimits, []);
});

test("a read without an account id is shown but never cached", () => {
  const { service, saved } = serviceHarness();
  service.setUsageRead({ accountKey: null, rateLimits: [weekly(50)], observedAt: Date.now() });
  assert.equal(service.snapshot().rateLimits.length, 1);
  assert.equal(saved.length, 0);
});

test("only a rollout rate record newer than the start-up baseline asks for a read", () => {
  const { service, store, rebuild } = serviceHarness();
  let hints = 0;
  service.on("usage-hint", () => (hints += 1));
  const session = { threadId: "t", origin: "desktop", mode: "idle", attention: null, updatedAt: 0, parentThreadId: null, artifacts: [], tokensUsed: null, model: null } as never;
  store.entries = [{ session, rateLimits: [weekly(1)], rateLimitsAt: 1_000 }];
  rebuild();
  rebuild();
  assert.equal(hints, 0, "records already on disk are the baseline");
  assert.deepEqual(service.snapshot().rateLimits, [], "rollout numbers are never shown");
  store.entries = [{ session, rateLimits: [weekly(1)], rateLimitsAt: 2_000 }];
  rebuild();
  rebuild();
  assert.equal(hints, 1);
});

test("a changed credential stamp is reported once, after it holds for two checks", async () => {
  const { service } = serviceHarness(null, ["s1", "s1", null, "s2", "s2", "s2"]);
  let changes = 0;
  service.on("auth-changed", () => (changes += 1));
  service.setUsageRead({ accountKey: "a", rateLimits: [weekly(40)], observedAt: Date.now() });
  for (let check = 0; check < 6; check += 1) await service.checkAuth();
  assert.equal(changes, 1);
  assert.equal(service.snapshot().usageStatus?.state, "checking");
  assert.deepEqual(service.snapshot().rateLimits, []);
});

test("a failed start backs off briefly, and a recycle lifts the block", async () => {
  const { client, children, errors } = harness((message, child) => {
    if (message.method === "initialize") child.fail(message.id, "boom");
  });
  client.requestUsageRefresh("poll");
  await settle();
  client.requestUsageRefresh("poll");
  await settle();
  assert.equal(children.length, 1, "no respawn inside the backoff");
  assert.match(errors.at(-1)!.message, /5초 뒤에 다시 시도합니다/);
  client.recycle();
  await settle();
  assert.equal(children.length, 2);
  client.dispose();
});

test("while a restart waits for a turn, the old child's usage is never published", async () => {
  const { client, children, reads, readCount } = harness();
  client.requestUsageRefresh("initial");
  await settle();
  await client.startInstruction({
    threadId: "thread-1",
    rolloutPath: "rollout.jsonl",
    text: "hi",
    model: "gpt-5.6-luna",
    effort: "low",
  });
  client.recycle();
  // The running turn keeps notifying on the old child, and the poll keeps firing.
  children[0]!.notify("account/rateLimits/updated", { rateLimits: { limitId: "codex" } });
  client.requestUsageRefresh("poll");
  await settle();
  assert.equal(readCount(), 1);
  assert.equal(reads.length, 1);
  children[0]!.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await settle();
  assert.equal(children.length, 2);
  assert.equal(reads.length, 2, "exactly one read, from the new child");
  client.dispose();
});

test("a read that was already in flight when the login changed is discarded", async () => {
  let release: (() => void) | null = null;
  const { client, children, reads } = harness((message, child) => {
    if (message.method === "initialize") child.reply(message.id, {});
    if (message.method === "thread/resume") child.reply(message.id, { thread: { id: "thread-1" } });
    if (message.method === "turn/start") child.reply(message.id, { turn: { id: "turn-1" } });
    if (message.method === "account/rateLimits/read") {
      if (children.length === 1) release = () => child.reply(message.id, TWO_BUCKETS);
      else child.reply(message.id, TWO_BUCKETS);
    }
  });
  await client.startInstruction({ threadId: "thread-1", rolloutPath: "r", text: "hi", model: "m", effort: "low" });
  client.requestUsageRefresh("poll");
  await settle();
  client.recycle();
  release!();
  await settle();
  assert.equal(reads.length, 0);
  children[0]!.notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await settle();
  assert.equal(reads.length, 1);
  client.dispose();
});
