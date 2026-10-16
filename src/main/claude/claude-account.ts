import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Which Claude account the local CLI is signed in as.
//
// Codex answers this from the backend: every `account/rateLimits/read` carries an
// `accountId`, so two logins can be told apart by the numbers themselves. Claude's
// `/usage` panel has no such field — it prints percentages and never says whose
// they are — so the identity has to come from the CLI's own config file, which
// records the signed-in account beside the tokens.
//
// Only the account identifiers are read here, and only their hash leaves this
// module. `.credentials.json` holds the tokens and is never opened: the same rule
// the Codex side follows with `auth.json`.

/**
 * Where the CLI keeps the signed-in account. The path has moved between releases,
 * and `CLAUDE_CONFIG_DIR` relocates it, so every candidate is tried and the first
 * one that actually names an account wins.
 */
export function claudeConfigFiles(
  home = os.homedir(),
  configDir = process.env.CLAUDE_CONFIG_DIR,
): string[] {
  const files: string[] = [];
  const override = configDir?.trim();
  if (override) files.push(path.join(override, ".claude.json"));
  files.push(path.join(home, ".claude.json"));
  files.push(path.join(home, ".claude", ".claude.json"));
  return files;
}

/** The `{...}` starting at `start`, ignoring braces that appear inside strings. */
function objectAt(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * The account key for one config file's text: SHA-256 over the account and its
 * organization. Both go in, because the same person signed in to two workspaces
 * has two separate quotas and the gauge must not carry one over the other.
 *
 * Null when the file does not say. The `oauthAccount` block is sliced out and
 * parsed on its own rather than parsing the whole file — `~/.claude.json` runs to
 * hundreds of kilobytes and is re-read on a timer.
 */
export function claudeAccountKeyFromConfig(text: string): string | null {
  const marker = text.indexOf('"oauthAccount"');
  if (marker < 0) return null;
  const start = text.indexOf("{", marker);
  if (start < 0) return null;
  const block = objectAt(text, start);
  if (!block) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(block);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const account = parsed as Record<string, unknown>;
  const accountUuid = asString(account.accountUuid);
  if (!accountUuid) return null;
  const organizationUuid = asString(account.organizationUuid) ?? "";
  return createHash("sha256").update(`${accountUuid}\n${organizationUuid}`).digest("hex");
}

/** Reads the current account key, or null when no candidate file names one. */
export type ClaudeAccountReader = () => string | null;

/**
 * The file is only read when its size or mtime moved, so the ticker can ask often
 * without re-parsing it. A null answer is not remembered: a logout, a half-written
 * replace, or a file locked by the CLI all look the same for one tick, and the
 * next call is the one that should find the truth.
 */
export function claudeAccountReader(files = claudeConfigFiles()): ClaudeAccountReader {
  let remembered: { stamp: string; key: string } | null = null;
  return () => {
    let stamp = "";
    for (const file of files) {
      try {
        const info = statSync(file);
        stamp += `${file}:${info.size}:${info.mtimeMs};`;
      } catch {
        stamp += `${file}:-;`;
      }
    }
    if (remembered && remembered.stamp === stamp) return remembered.key;

    for (const file of files) {
      try {
        const key = claudeAccountKeyFromConfig(readFileSync(file, "utf8"));
        if (key) {
          remembered = { stamp, key };
          return key;
        }
      } catch {
        // Missing, locked, or momentarily half-written: try the next candidate.
      }
    }
    remembered = null;
    return null;
  };
}
