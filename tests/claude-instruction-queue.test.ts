import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CLAUDE_INSTRUCTION_TTL_MS,
  clear,
  enqueue,
  isExpired,
  isNotchHookInstalled,
  MAX_CLAUDE_INSTRUCTION_LENGTH,
  peek,
  queuePath,
  queueRoot,
} from "../src/main/claude/claude-instruction-queue";

const sessionId = "3b65144b-2efa-4f62-9520-5749750a2e33";
const now = Date.parse("2026-08-01T04:00:00.000Z");
const projectRoot = path.resolve(__dirname, "..", "..");

async function fixtureHome(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "notch-claude-queue-"));
}

test("carries one instruction from enqueue through peek to clear", async () => {
  const home = await fixtureHome();
  try {
    assert.equal(peek(home, sessionId), null);

    const result = enqueue(home, sessionId, "  방금 고친 부분 테스트해줘  ", now);
    assert.equal(result.ok, true);
    assert.deepEqual(peek(home, sessionId), {
      text: "방금 고친 부분 테스트해줘",
      queuedAt: now,
      source: "codex-notch",
    });

    const stored = JSON.parse(await readFile(queuePath(home, sessionId), "utf8")) as Record<string, unknown>;
    assert.equal(stored.source, "codex-notch");
    assert.equal(stored.queuedAt, now);

    clear(home, sessionId);
    assert.equal(peek(home, sessionId), null);
    // Clearing an absent entry is what the expiry sweep does on every pass.
    clear(home, sessionId);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("rejects an empty instruction and anything past the notch length limit", async () => {
  const home = await fixtureHome();
  try {
    assert.deepEqual(enqueue(home, sessionId, "   ", now), { ok: false, reason: "empty" });
    assert.deepEqual(
      enqueue(home, sessionId, "가".repeat(MAX_CLAUDE_INSTRUCTION_LENGTH + 1), now),
      { ok: false, reason: "tooLong" },
    );
    assert.equal(
      enqueue(home, sessionId, "나".repeat(MAX_CLAUDE_INSTRUCTION_LENGTH), now).ok,
      true,
    );
    assert.equal(MAX_CLAUDE_INSTRUCTION_LENGTH, 300);

    // A crafted id must not be able to name a file outside the queue directory.
    assert.deepEqual(
      enqueue(home, "../settings", "노치 밖으로 쓰기", now),
      { ok: false, reason: "invalidSession" },
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("leaves no temporary file behind once an instruction is queued", async () => {
  const home = await fixtureHome();
  try {
    enqueue(home, sessionId, "첫 지시", now);
    enqueue(home, sessionId, "덮어쓴 지시", now + 1_000);
    const entries = await readdir(queueRoot(home));

    assert.deepEqual(entries, [`${sessionId}.json`]);
    assert.equal(peek(home, sessionId)?.text, "덮어쓴 지시");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("discards an instruction that waited longer than the injection window", () => {
  const entry = { text: "오래된 지시", queuedAt: now, source: "codex-notch" };

  assert.equal(isExpired(entry, now), false);
  assert.equal(isExpired(entry, now + CLAUDE_INSTRUCTION_TTL_MS - 1), false);
  assert.equal(isExpired(entry, now + CLAUDE_INSTRUCTION_TTL_MS), true);
  assert.equal(isExpired({ ...entry, queuedAt: Number.NaN }, now), true);
  assert.equal(CLAUDE_INSTRUCTION_TTL_MS, 30 * 60_000);
});

test("keeps the hook's expiry rule identical to the queue module's", async () => {
  const [module, hook] = await Promise.all([
    readFile(path.join(projectRoot, "src", "main", "claude", "claude-instruction-queue.ts"), "utf8"),
    readFile(path.join(projectRoot, "scripts", "claude-notch-hook.mjs"), "utf8"),
  ]);
  const ttl = /CLAUDE_INSTRUCTION_TTL_MS = ([^;]+);/u;
  const moduleTtl = ttl.exec(module)?.[1];
  const hookTtl = ttl.exec(hook)?.[1];

  // The hook cannot import the TypeScript module, so the constant is duplicated and
  // this is what stops the two copies from drifting apart.
  assert.ok(moduleTtl);
  assert.equal(hookTtl, moduleTtl);
  assert.match(module, />= CLAUDE_INSTRUCTION_TTL_MS/u);
  assert.match(hook, />= CLAUDE_INSTRUCTION_TTL_MS/u);
});

test("guards the hook against loops, replays and its own failures", async () => {
  const hook = await readFile(path.join(projectRoot, "scripts", "claude-notch-hook.mjs"), "utf8");
  const remove = hook.indexOf("rmSync(file");
  const emit = hook.indexOf("process.stdout.write");

  assert.match(hook, /payload\.stop_hook_active === true\) return;/u);
  // Deleting after emitting would replay the same instruction on every later turn.
  assert.ok(remove >= 0 && emit > remove);
  assert.match(hook, /process\.exitCode = 0;/u);
  assert.doesNotMatch(hook, /process\.exit\(/u);
  assert.doesNotMatch(hook, /from "(?!node:)/u);
});

test("treats the notch hook as installed only when a Stop hook names it", async () => {
  const home = await fixtureHome();
  const settings = path.join(home, "settings.json");
  try {
    assert.equal(isNotchHookInstalled(home), false);

    await writeFile(settings, JSON.stringify({ hooks: { Stop: [] } }), "utf8");
    assert.equal(isNotchHookInstalled(home), false);

    await writeFile(settings, JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "node other.mjs" }] }],
        Stop: [{ hooks: [{ type: "command", command: "node C:/notch/scripts/claude-notch-hook.mjs" }] }],
      },
    }), "utf8");
    assert.equal(isNotchHookInstalled(home), true);

    // A hook registered on another event does not make the Stop path work.
    await writeFile(settings, JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ command: "node claude-notch-hook.mjs" }] }] },
    }), "utf8");
    assert.equal(isNotchHookInstalled(home), false);

    await writeFile(settings, "{ not json", "utf8");
    assert.equal(isNotchHookInstalled(home), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
