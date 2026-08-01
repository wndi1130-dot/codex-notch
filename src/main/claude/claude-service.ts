import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { ClaudeUsageReader, selectClaudeRates } from "./claude-usage";
import path from "node:path";
import type { ArtifactView, NotchSnapshot, SessionProgress } from "../../shared/contracts";
import { emptySnapshot } from "../../shared/contracts";
import { ClaudeSessionStore } from "./claude-session-store";

const ACTIVE_MODES = new Set<SessionProgress["mode"]>(["thinking", "working", "waiting"]);
// A single tool call can run for a long time without appending to the transcript
// — a build, a test suite, a long agent. The cutoff only has to retire sessions
// that died mid-turn, since the registry already removes closed ones.
const ACTIVE_MAX_AGE_MS = 45 * 60_000;
const MAX_VISIBLE_SESSIONS = 8;
const SNAPSHOT_ARTIFACT_LIMIT = 20;
const REBUILD_INTERVAL_MS = 1_000;
// Each probe spawns a CLI process, so it runs on a slow cadence of its own.
const USAGE_POLL_INTERVAL_MS = 5 * 60_000;

function sessionPriority(session: SessionProgress): number {
  const attention = session.attention ? 1_000_000 : 0;
  const active = ACTIVE_MODES.has(session.mode) ? 100_000 : 0;
  return attention + active + session.updatedAt / 10_000_000_000;
}

export function visibleClaudeSessions(
  sessions: SessionProgress[],
  now: number,
): SessionProgress[] {
  return sessions
    .filter(
      (session) =>
        (ACTIVE_MODES.has(session.mode) || session.mode === "error") &&
        now - session.updatedAt <= ACTIVE_MAX_AGE_MS,
    )
    .sort((left, right) => sessionPriority(right) - sessionPriority(left))
    .slice(0, MAX_VISIBLE_SESSIONS);
}

function artifactKey(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

export function collectArtifacts(sessions: SessionProgress[]): ArtifactView[] {
  const byPath = new Map<string, ArtifactView>();
  for (const session of sessions) {
    for (const artifact of session.artifacts) {
      const key = artifactKey(artifact.path);
      const known = byPath.get(key);
      if (!known || known.updatedAt < artifact.updatedAt) byPath.set(key, artifact);
    }
  }
  return [...byPath.values()]
    .sort((left, right) => right.updatedAt - left.updatedAt || left.name.localeCompare(right.name))
    .slice(0, SNAPSHOT_ARTIFACT_LIMIT);
}

function snapshotSignature(snapshot: NotchSnapshot): string {
  return JSON.stringify({ ...snapshot, elapsedMs: 0, updatedAt: 0 });
}

export class ClaudeService extends EventEmitter {
  readonly #store: ClaudeSessionStore;
  #snapshot: NotchSnapshot = emptySnapshot("claude");
  #snapshotSignature = "";
  #ticker: NodeJS.Timeout | null = null;
  #present = false;
  readonly #usage: ClaudeUsageReader;
  #rateLimits: RateLimitView[] = [];
  #usageTimer: NodeJS.Timeout | null = null;

  constructor(store = new ClaudeSessionStore(), usage = new ClaudeUsageReader()) {
    super();
    this.#usage = usage;
    this.#store = store;
    this.#present = existsSync(this.#store.projectsRoot);
    this.#store.on("change", () => this.#rebuild());
  }

  /** Spawning the CLI is expensive, so the quota is probed on a slow cadence. */
  #refreshUsage(): void {
    void this.#usage.read().then((rates) => {
      if (!rates.length) return;
      this.#rateLimits = rates;
      this.#rebuild();
    });
  }

  start(): void {
    this.#store.start();
    this.#ticker = setInterval(() => this.#rebuild(), REBUILD_INTERVAL_MS);
    this.#refreshUsage();
    this.#usageTimer = setInterval(() => this.#refreshUsage(), USAGE_POLL_INTERVAL_MS);
  }

  stop(): void {
    this.#store.stop();
    if (this.#usageTimer) clearInterval(this.#usageTimer);
    this.#usageTimer = null;
    if (this.#ticker) clearInterval(this.#ticker);
    this.#ticker = null;
  }

  snapshot(): NotchSnapshot {
    return this.#snapshot;
  }

  artifact(filePath: string): ArtifactView | null {
    if (!filePath.trim() || !path.isAbsolute(filePath)) return null;
    const requested = artifactKey(filePath);
    return (
      this.#snapshot.artifacts.find(
        (candidate) => candidate.exists && artifactKey(candidate.path) === requested,
      ) ?? null
    );
  }

  #rebuild(): void {
    const now = Date.now();
    const parsed = this.#store.sessions();
    // Once Claude has been seen on the machine it stays present; before that the
    // check is cheap enough to repeat.
    if (!this.#present) this.#present = existsSync(this.#store.projectsRoot);
    const sessions = visibleClaudeSessions(parsed, now);
    const primary = sessions[0] ?? null;
    const artifacts = collectArtifacts(sessions);

    const next: NotchSnapshot = primary
      ? {
          vendor: "claude",
          present: true,
          connected: true,
          primarySessionId: primary.threadId,
          mode: primary.mode,
          phase: primary.phase,
          detail: primary.detail,
          elapsedMs: primary.startedAt ? Math.max(0, now - primary.startedAt) : 0,
          attention: primary.attention,
          sessions,
          artifacts,
          rateLimits: selectClaudeRates(this.#rateLimits, primary.model),
          updatedAt: now,
        }
      : {
          ...emptySnapshot("claude"),
          present: this.#present,
          connected: parsed.length > 0,
          artifacts,
          rateLimits: this.#rateLimits,
          updatedAt: now,
        };

    this.#snapshot = next;
    const signature = snapshotSignature(next);
    const changed = signature !== this.#snapshotSignature;
    this.#snapshotSignature = signature;
    // A live session animates elapsedMs, so it emits on every tick; an idle notch
    // emits only when the snapshot content itself changes.
    const live = sessions.some(
      (session) => ACTIVE_MODES.has(session.mode) || session.attention !== null,
    );
    if (live || changed) this.emit("snapshot", next);
  }
}
