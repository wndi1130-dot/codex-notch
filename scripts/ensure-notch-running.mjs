// Brings the notch back when an agent session starts.
//
// Registered as a SessionStart hook on both sides (Claude `settings.json`,
// Codex `hooks.json`). It answers one question — is the notch already up — and
// launches it if not. Hooks run on the agent's critical path, so this must be
// fast, silent, and incapable of failing loudly: every path exits 0 with no
// stdout. To remove it, delete the SessionStart entry that names this file.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const LOCAL_APP_DATA = process.env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local");
const APP_DATA = process.env.APPDATA ?? path.join(homedir(), "AppData", "Roaming");
const MARKER = path.join(LOCAL_APP_DATA, "codex-notch", "runtime.json");
// Kept in step with RUNTIME_MARKER_STALE_MS in src/main/runtime-marker.ts, which
// a test asserts. The hook stays dependency-free on purpose: it must run before
// anything is built and must never fail because a bundle moved.
const STALE_MS = 180_000;
const SHORTCUT = path.join(
  APP_DATA,
  "Microsoft",
  "Windows",
  "Start Menu",
  "Programs",
  "Codex Notch.lnk",
);

function alreadyRunning() {
  let marker;
  try {
    marker = JSON.parse(readFileSync(MARKER, "utf8"));
  } catch {
    return false;
  }
  const pid = Number(marker?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  // The pid alone lies twice over: Windows recycles pids, so a marker left by a
  // crashed notch eventually names a stranger and this hook would answer "up"
  // forever. Only a live notch keeps the beat moving, so an old stamp means the
  // notch is gone whatever the pid says. A marker without a beat predates that
  // build and cannot prove anything either.
  const beat = Number(marker?.heartbeatAt);
  if (!Number.isFinite(beat) || Date.now() - beat > STALE_MS) return false;
  try {
    // Signal 0 probes for existence without touching the process. EPERM means it
    // is alive under another owner, which still counts.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function launch() {
  if (!existsSync(SHORTCUT)) return;
  // The shortcut carries the target, arguments and working directory, so the
  // shell resolves them and owns the child. Spawning the executable here would
  // tie the notch's lifetime to a hook process that is about to exit.
  const child = spawn("cmd.exe", ["/c", "start", "", SHORTCUT], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

try {
  if (process.platform === "win32" && !alreadyRunning()) launch();
} catch {
  // A launcher that throws must never surface in the agent's session.
}
process.exitCode = 0;
