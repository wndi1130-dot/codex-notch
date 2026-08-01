import assert from "node:assert/strict";
import test from "node:test";
import {
  ClaudeUsageReader,
  parseResetStamp,
  parseUsagePanel,
  resolveClaudeCommand,
} from "../src/main/claude/claude-usage";

// Captured verbatim from `claude -p "/usage" --no-session-persistence` on Windows.
const PANEL = [
  "You are currently using your subscription to power your Claude Code usage",
  "",
  "Current session: 31% used · resets Aug 1, 6pm (Asia/Seoul)",
  "Current week (all models): 97% used · resets Aug 5, 6am (Asia/Seoul)",
  "Current week (Fable): 100% used · resets Aug 5, 5:59am (Asia/Seoul)",
  "",
  "What's contributing to your limits usage?",
  "Last 24h · 1727 requests · 18 sessions",
].join("\n");

const NOW = new Date(2026, 7, 1, 12, 0, 0).getTime();

test("reads the session and the tightest weekly bucket from the usage panel", () => {
  const rates = parseUsagePanel(PANEL, NOW);

  assert.equal(rates.length, 2);
  const session = rates[0]!;
  assert.equal(session.id, "claude:session");
  assert.equal(session.usedPercent, 31);
  assert.equal(session.remainingPercent, 69);
  assert.equal(session.windowMinutes, 300);

  // Two weekly buckets are printed; the one that will actually stop work wins.
  const weekly = rates[1]!;
  assert.equal(weekly.usedPercent, 100);
  assert.match(weekly.label, /Fable/);
  assert.equal(weekly.windowMinutes, 7 * 24 * 60);
});

test("resolves reset stamps and rolls a past month into next year", () => {
  const sameDay = parseResetStamp("Aug 1, 6pm (Asia/Seoul)", NOW);
  assert.equal(new Date(sameDay!).getHours(), 18);
  assert.equal(new Date(sameDay!).getDate(), 1);

  const withMinutes = parseResetStamp("Aug 5, 5:59am (Asia/Seoul)", NOW);
  assert.equal(new Date(withMinutes!).getHours(), 5);
  assert.equal(new Date(withMinutes!).getMinutes(), 59);

  const decemberFromJanuary = parseResetStamp("Dec 31, 6am", new Date(2027, 0, 2).getTime());
  assert.ok(decemberFromJanuary! > new Date(2027, 0, 2).getTime());

  assert.equal(parseResetStamp("나중에", NOW), null);
  assert.equal(parseResetStamp(undefined, NOW), null);
});

test("returns nothing when the CLI is missing or refuses, and never probes twice at once", async () => {
  let calls = 0;
  const failing = new ClaudeUsageReader({
    run: async () => {
      calls += 1;
      throw new Error("claude: not found");
    },
  });
  assert.deepEqual(await failing.read(NOW), []);
  assert.equal(calls, 1);

  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let probes = 0;
  const slow = new ClaudeUsageReader({
    run: async () => {
      probes += 1;
      await gate;
      return PANEL;
    },
  });
  const first = slow.read(NOW);
  const second = slow.read(NOW);
  release!();
  const [a, b] = await Promise.all([first, second]);
  // Each probe spawns a process, so overlapping calls must share one.
  assert.equal(probes, 1);
  assert.equal(a.length, 2);
  assert.deepEqual(a, b);
});

test("asks the vendor CLI instead of touching the user's credentials", async () => {
  let seen: { command: string; args: string[] } | null = null;
  const reader = new ClaudeUsageReader({
    command: "claude.cmd",
    run: async (command, args) => {
      seen = { command, args };
      return PANEL;
    },
  });
  await reader.read(NOW);

  assert.deepEqual(seen, {
    command: "claude.cmd",
    args: ["-p", "/usage", "--no-session-persistence", "--output-format", "text"],
  });
});

test("resolves an executable the notch can actually spawn", () => {
  // Node refuses to execFile a .cmd shim without a shell, and the notch is
  // launched through Explorer, so PATH cannot be relied on either.
  const resolved = resolveClaudeCommand();
  if (process.platform === "win32") {
    assert.match(resolved, /claude\.(exe|cmd)$/i);
    assert.ok(resolved.includes("\\") || resolved.includes("/"), "절대 경로여야 한다");
  } else {
    assert.equal(resolved, "claude");
  }
});
