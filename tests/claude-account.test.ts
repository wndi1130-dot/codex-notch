import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  claudeAccountKeyFromConfig,
  claudeAccountReader,
  claudeConfigFiles,
} from "../src/main/claude/claude-account";

// Trimmed from a real `~/.claude.json`: the block sits between hundreds of
// kilobytes of unrelated keys, which is why only it is parsed.
function config(accountUuid: string | null, organizationUuid = "org-1"): string {
  const account = accountUuid === null
    ? "{}"
    : JSON.stringify({ accountUuid, organizationUuid, emailAddress: "user@example.com" });
  return `{
  "numStartups": 24,
  "tipsHistory": { "brace": "}" },
  "oauthAccount": ${account},
  "cachedUsageUtilization": { "accountUuid": "${accountUuid ?? ""}" }
}`;
}

test("keys an account by its user and organization, not by anything else in the file", () => {
  const key = claudeAccountKeyFromConfig(config("uuid-a"));
  assert.match(key ?? "", /^[0-9a-f]{64}$/u);

  // Same login, same key — the surrounding keys churn constantly.
  assert.equal(claudeAccountKeyFromConfig(config("uuid-a")), key);

  // Another user, or the same user in another workspace, is another account:
  // each has its own quota, so the numbers must not carry across.
  assert.notEqual(claudeAccountKeyFromConfig(config("uuid-b")), key);
  assert.notEqual(claudeAccountKeyFromConfig(config("uuid-a", "org-2")), key);
});

test("reports no account rather than guessing when the config does not name one", () => {
  assert.equal(claudeAccountKeyFromConfig(config(null)), null);
  assert.equal(claudeAccountKeyFromConfig("{}"), null);
  assert.equal(claudeAccountKeyFromConfig(""), null);
  // A file caught mid-write is not an account, and must not crash the ticker.
  assert.equal(claudeAccountKeyFromConfig('{"oauthAccount": {"accountUuid":'), null);
  assert.equal(claudeAccountKeyFromConfig('{"oauthAccount": "not an object"}'), null);
  // Braces inside strings must not end the block early.
  assert.equal(claudeAccountKeyFromConfig('{"oauthAccount": {"note": "}", "accountUuid": "uuid-c"}}')
    !== null, true);
});

test("reads the account from the first candidate file that names one", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codex-notch-claude-account-"));
  try {
    const primary = path.join(directory, ".claude.json");
    const legacy = path.join(directory, ".claude", ".claude.json");
    mkdirSync(path.dirname(legacy), { recursive: true });
    const reader = claudeAccountReader([primary, legacy]);

    // No file at all: unknown, not a switch.
    assert.equal(reader(), null);

    writeFileSync(legacy, config("uuid-legacy"));
    assert.equal(reader(), claudeAccountKeyFromConfig(config("uuid-legacy")));

    // The newer location outranks the older one while both exist.
    writeFileSync(primary, config("uuid-primary"));
    assert.equal(reader(), claudeAccountKeyFromConfig(config("uuid-primary")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("re-reads only when a candidate file changes", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codex-notch-claude-account-"));
  try {
    const file = path.join(directory, ".claude.json");
    writeFileSync(file, config("uuid-first"));
    const reader = claudeAccountReader([file]);
    const first = reader();
    assert.ok(first);
    assert.equal(reader(), first);

    writeFileSync(file, config("uuid-second"));
    const second = reader();
    assert.ok(second);
    assert.notEqual(second, first);

    // A vanished file is not a switch to "no account"; the caller keeps the last
    // known login rather than blanking the gauge on a transient read failure.
    rmSync(file, { force: true });
    assert.equal(reader(), null);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("honours CLAUDE_CONFIG_DIR and still falls back to the default locations", () => {
  const home = path.join("C:", "Users", "someone");
  const files = claudeConfigFiles(home, "D:\\claude-config");
  assert.equal(files[0], path.join("D:\\claude-config", ".claude.json"));
  assert.ok(files.includes(path.join(home, ".claude.json")));

  const withoutOverride = claudeConfigFiles(home, "");
  assert.ok(!withoutOverride[0]?.includes("claude-config"));
  assert.equal(withoutOverride.length, 2);
});
