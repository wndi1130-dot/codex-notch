import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

// A tiny "am I running" marker, written where a launcher can find it without
// knowing whether the notch is installed or running from a checkout — the two
// use different userData directories, and a session hook has milliseconds to
// decide, not enough to shell out and enumerate processes.

export interface RuntimeMarker {
  pid: number;
  startedAt: number;
}

export function runtimeMarkerPath(localAppData: string): string {
  return path.join(localAppData, "codex-notch", "runtime.json");
}

export function writeRuntimeMarker(filePath: string, marker: RuntimeMarker): void {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(marker)}\n`, "utf8");
  } catch {
    // The marker is an optimisation for the launcher, never a requirement.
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
    return { pid, startedAt };
  } catch {
    return null;
  }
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
