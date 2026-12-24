import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

// A tiny "am I running" marker, written where a launcher can find it without
// knowing whether the notch is installed or running from a checkout — the two
// use different userData directories, and a session hook has milliseconds to
// decide, not enough to shell out and enumerate processes.
//
// The pid alone cannot answer the question. Windows recycles pids, so a marker
// left behind by a notch that crashed eventually names some unrelated process
// and the launcher reads that as "already running" forever. A start-up write
// cannot answer it either: one write that silently failed leaves the file
// pointing at a dead run for as long as the notch stays up. Hence the beat —
// only a live notch keeps `heartbeatAt` moving, so a stale stamp is proof of
// death no matter which pid the file names.

export const RUNTIME_MARKER_HEARTBEAT_MS = 60_000;
// Three missed beats. Long enough that a busy machine cannot be mistaken for a
// dead one, short enough that the next session start revives a crashed notch.
export const RUNTIME_MARKER_STALE_MS = 3 * RUNTIME_MARKER_HEARTBEAT_MS;

export interface RuntimeMarker {
  pid: number;
  startedAt: number;
  heartbeatAt: number;
}

export function runtimeMarkerPath(localAppData: string): string {
  return path.join(localAppData, "codex-notch", "runtime.json");
}

/**
 * Replaces the marker atomically: the launcher reads this file on the agent's
 * critical path and must never catch a half-written beat.
 */
export function writeRuntimeMarker(filePath: string, marker: RuntimeMarker): void {
  const temporaryPath = `${filePath}.${marker.pid}.tmp`;
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(temporaryPath, `${JSON.stringify(marker)}\n`, "utf8");
    try {
      renameSync(temporaryPath, filePath);
    } catch {
      rmSync(filePath, { force: true });
      renameSync(temporaryPath, filePath);
    }
  } catch {
    // The marker is an optimisation for the launcher, never a requirement.
    try {
      rmSync(temporaryPath, { force: true });
    } catch {
      // Nothing left to do: a leftover temp file is inert.
    }
  }
}

export function clearRuntimeMarker(filePath: string): void {
  try {
    rmSync(filePath, { force: true });
  } catch {
    // A stale marker is handled by the liveness check on the reader's side.
  }
}

export function readRuntimeMarker(filePath: string): RuntimeMarker | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const pid = typeof record.pid === "number" ? record.pid : Number.NaN;
    const startedAt = typeof record.startedAt === "number" ? record.startedAt : Number.NaN;
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(startedAt)) return null;
    // A marker from a build that predates the beat only knows when it started,
    // which is the most generous stamp it can offer.
    const beat = typeof record.heartbeatAt === "number" ? record.heartbeatAt : startedAt;
    if (!Number.isFinite(beat)) return null;
    return { pid, startedAt, heartbeatAt: beat };
  } catch {
    return null;
  }
}

/**
 * A clock that jumped backwards would otherwise retire a healthy notch, so a
 * beat from the future counts as fresh.
 */
export function isMarkerFresh(
  marker: RuntimeMarker,
  now: number,
  maxAgeMs: number = RUNTIME_MARKER_STALE_MS,
): boolean {
  return now - marker.heartbeatAt <= maxAgeMs;
}

/**
 * A crash leaves the marker behind, so the file alone proves nothing. Signal 0
 * asks the kernel whether the pid exists without touching the process; EPERM
 * means it exists under another owner, which still counts as alive.
 */
export function isProcessAlive(pid: number, kill: (id: number, signal: number) => void): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}
