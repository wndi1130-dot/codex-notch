// Codex Notch `Stop` hook for Claude Code. It consumes one queued instruction from
// ~/.claude/notch-queue/<session_id>.json and hands it to the agent as the next turn.
// The entry is deleted before it is emitted, entries older than 30 minutes are dropped,
// and every failure exits 0 with empty stdout so a broken hook can never block a session.
// To remove: delete the "Stop" entry that names this file from ~/.claude/settings.json.

import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// Mirrors CLAUDE_INSTRUCTION_TTL_MS in src/main/claude/claude-instruction-queue.ts.
// The two values are kept identical by tests/claude-instruction-queue.test.ts.
const CLAUDE_INSTRUCTION_TTL_MS = 30 * 60_000;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

function readPayload() {
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function run() {
  const payload = readPayload();
  if (!payload) return;
  // The agent re-enters this hook after acting on a blocked stop. Returning here is
  // what keeps one injected instruction from turning into an endless turn chain.
  if (payload.stop_hook_active === true) return;

  const sessionId = typeof payload.session_id === "string" ? payload.session_id : "";
  if (!SESSION_ID.test(sessionId)) return;

  const file = path.join(homedir(), ".claude", "notch-queue", `${sessionId}.json`);
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return;
  }
  // Consume before emitting: deleting afterwards would replay the same instruction
  // on every following turn if this process died in between.
  try {
    rmSync(file, { force: true });
  } catch {
    // Best effort — a leftover file expires on its own.
  }

  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return;
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
  const text = typeof entry.text === "string" ? entry.text.trim() : "";
  const queuedAt = typeof entry.queuedAt === "number" ? entry.queuedAt : Number.NaN;
  if (!text || !Number.isFinite(queuedAt)) return;
  if (Date.now() - queuedAt >= CLAUDE_INSTRUCTION_TTL_MS) return;

  process.stdout.write(JSON.stringify({ decision: "block", reason: text }));
}

try {
  run();
} catch {
  // A hook that throws must still leave the session usable, so the failure is
  // swallowed and stdout stays empty.
}
// Setting the code, instead of exiting outright, keeps a pending stdout write whole.
process.exitCode = 0;
