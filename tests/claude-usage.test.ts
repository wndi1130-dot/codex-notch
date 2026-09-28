import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ClaudeUsageReader,
  parseResetStamp,
  parseUsagePanel,
  resolveClaudeCommand,
  selectClaudeRates,
  usageProbeEnv,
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

test("reads every bucket and puts the overall weekly ceiling first", () => {
  const rates = parseUsagePanel(PANEL, NOW);

  // The gauge takes the first weekly it finds, so the overall ceiling leads.
  assert.equal(rates[0]!.id, "claude:weekly:all-models");
  assert.equal(rates[0]!.usedPercent, 97);
  assert.equal(rates[1]!.id, "claude:weekly:fable");
  assert.equal(rates[1]!.usedPercent, 100);

  const session = rates.find((rate) => rate.id === "claude:session")!;
  assert.equal(session.usedPercent, 31);
  assert.equal(session.remainingPercent, 69);
  assert.equal(session.windowMinutes, 300);
});

test("shows a model's own weekly slice only while that model is running", () => {
  const rates = parseUsagePanel(PANEL, NOW);

  const onFable = selectClaudeRates(rates, "claude-fable-5").map((rate) => rate.id);
  assert.deepEqual(onFable, ["claude:weekly:all-models", "claude:weekly:fable", "claude:session"]);

  // An Opus session burns no Fable allowance, so that row would be noise.
  const onOpus = selectClaudeRates(rates, "claude-opus-5").map((rate) => rate.id);
  assert.deepEqual(onOpus, ["claude:weekly:all-models", "claude:session"]);
  assert.deepEqual(selectClaudeRates(rates, null).map((rate) => rate.id),
    ["claude:weekly:all-models", "claude:session"]);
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
  assert.equal(a.length, 3);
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
    args: [
      "-p",
      "/usage",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--setting-sources=",
      "--output-format",
      "text",
    ],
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

test("picks the newest native build by version number, not by string order", () => {
  if (process.platform !== "win32") return;
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-notch-claude-"));
  try {
    const root = path.join(home, "AppData", "Local", "Claude-3p", "claude-code");
    for (const version of ["2.1.9", "2.1.219", "2.1.12"]) {
      mkdirSync(path.join(root, version), { recursive: true });
      writeFileSync(path.join(root, version, "claude.exe"), "");
    }
    assert.equal(resolveClaudeCommand(home), path.join(root, "2.1.219", "claude.exe"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("prefers the desktop app's newer build over a stale Claude-3p one", () => {
  if (process.platform !== "win32") return;
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-notch-claude-"));
  try {
    const stale = path.join(home, "AppData", "Local", "Claude-3p", "claude-code", "2.1.219");
    const desktop = path.join(home, "AppData", "Roaming", "Claude", "claude-code");
    for (const directory of [stale, path.join(desktop, "2.1.280"), path.join(desktop, "2.1.281")]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, "claude.exe"), "");
    }
    assert.equal(resolveClaudeCommand(home), path.join(desktop, "2.1.281", "claude.exe"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the probe drops credentials that would outrank the subscription login", () => {
  const env = usageProbeEnv({
    ANTHROPIC_API_KEY: "a",
    Anthropic_Auth_Token: "b",
    CLAUDE_CODE_OAUTH_TOKEN: "c",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
    CLAUDE_CODE_ENTRYPOINT: "desktop",
    PATH: "p",
  });
  assert.deepEqual(env, {
    ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
    CLAUDE_CODE_ENTRYPOINT: "desktop",
    PATH: "p",
  });
});

test("finds the Store app's build in its package cache when Roaming shows nothing", () => {
  // A notch started from the Startup folder runs outside the MSIX package, so
  // the desktop build is only reachable through the package's own cache.
  if (process.platform !== "win32") return;
  const home = mkdtempSync(path.join(os.tmpdir(), "codex-notch-claude-"));
  try {
    const stale = path.join(home, "AppData", "Local", "Claude-3p", "claude-code", "2.1.219");
    const packaged = path.join(
      home, "AppData", "Local", "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude", "claude-code",
    );
    for (const directory of [stale, path.join(packaged, "2.1.284")]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, "claude.exe"), "");
    }
    mkdirSync(path.join(home, "AppData", "Local", "Packages", "Microsoft.Other_123"), { recursive: true });
    assert.equal(resolveClaudeCommand(home), path.join(packaged, "2.1.284", "claude.exe"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
