import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Claude Code exposes no control pipe and no listening port, so a running session
 * cannot be pushed into from outside. What it does have is the `Stop` hook, which
 * runs when a turn ends and can hand the agent text for the next turn. The notch
 * therefore leaves one instruction in a queue file and `scripts/claude-notch-hook.mjs`
 * consumes it. Both sides must agree on the layout and on the expiry rule below.
 */
export const MAX_CLAUDE_INSTRUCTION_LENGTH = 300;
/** An older entry would surface in a context it was never written for. */
export const CLAUDE_INSTRUCTION_TTL_MS = 30 * 60_000;
export const CLAUDE_INSTRUCTION_SOURCE = "codex-notch";

const QUEUE_DIRECTORY = "notch-queue";
const SETTINGS_FILE = "settings.json";
const HOOK_MARKER = "claude-notch-hook";
// Session ids are uuids. The pattern is what keeps a crafted id from escaping the
// queue directory, so it allows no separator and no leading dot.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

let temporaryCounter = 0;

export interface ClaudeInstructionEntry {
  text: string;
  queuedAt: number;
  source: string;
}

export type EnqueueRejection = "invalidSession" | "empty" | "tooLong";

export type EnqueueResult =
  | { ok: true; entry: ClaudeInstructionEntry }
  | { ok: false; reason: EnqueueRejection };

/** The Claude home directory. Every entry point takes it so tests can redirect. */
export function claudeHome(): string {
  return path.join(os.homedir(), ".claude");
}

export function isSessionId(value: string): boolean {
  return SESSION_ID.test(value);
}

export function queueRoot(home: string = claudeHome()): string {
  return path.join(home, QUEUE_DIRECTORY);
}

export function queuePath(home: string, sessionId: string): string {
  if (!isSessionId(sessionId)) throw new Error("Claude 세션 id가 올바르지 않습니다.");
  return path.join(queueRoot(home), `${sessionId}.json`);
}

export function isExpired(entry: ClaudeInstructionEntry, now: number): boolean {
  if (!Number.isFinite(entry.queuedAt)) return true;
  return now - entry.queuedAt >= CLAUDE_INSTRUCTION_TTL_MS;
}

export function parseEntry(raw: string): ClaudeInstructionEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const text = typeof record.text === "string" ? record.text.trim() : "";
  const queuedAt = typeof record.queuedAt === "number" && Number.isFinite(record.queuedAt)
    ? record.queuedAt
    : null;
  if (!text || queuedAt === null) return null;
  return {
    text,
    queuedAt,
    source: typeof record.source === "string" ? record.source : CLAUDE_INSTRUCTION_SOURCE,
  };
}

export function enqueue(
  home: string,
  sessionId: string,
  text: string,
  now: number = Date.now(),
): EnqueueResult {
  if (!isSessionId(sessionId)) return { ok: false, reason: "invalidSession" };
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (trimmed.length > MAX_CLAUDE_INSTRUCTION_LENGTH) return { ok: false, reason: "tooLong" };

  const entry: ClaudeInstructionEntry = {
    text: trimmed,
    queuedAt: now,
    source: CLAUDE_INSTRUCTION_SOURCE,
  };
  const file = queuePath(home, sessionId);
  mkdirSync(path.dirname(file), { recursive: true });
  // The hook can read at any moment, so the entry becomes visible only once it is
  // whole: write beside the target, then rename over it.
  temporaryCounter += 1;
  const temporary = `${file}.${process.pid}-${temporaryCounter}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(entry)}\n`, "utf8");
    renameSync(temporary, file);
  } catch (error: unknown) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return { ok: true, entry };
}

export function peek(home: string, sessionId: string): ClaudeInstructionEntry | null {
  try {
    return parseEntry(readFileSync(queuePath(home, sessionId), "utf8"));
  } catch {
    return null;
  }
}

export function clear(home: string, sessionId: string): void {
  try {
    rmSync(queuePath(home, sessionId), { force: true });
  } catch {
    // A queue file that cannot be removed is retried on the next poll.
  }
}

/**
 * Without the hook registered the queue file is never read, so an instruction
 * would look accepted and go nowhere. The settings file is only ever read here —
 * the notch does not register the hook on the user's behalf.
 */
export function isNotchHookInstalled(home: string = claudeHome()): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path.join(home, SETTINGS_FILE), "utf8"));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const hooks = (parsed as Record<string, unknown>).hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return false;
  const stop = (hooks as Record<string, unknown>).Stop;
  if (stop === undefined || stop === null) return false;
  try {
    return (JSON.stringify(stop) ?? "").includes(HOOK_MARKER);
  } catch {
    return false;
  }
}
