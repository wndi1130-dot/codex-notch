import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import type {
  ArtifactView,
  NotchSnapshot,
  RateLimitView,
  SessionProgress,
} from "../../shared/contracts";
import { emptySnapshot } from "../../shared/contracts";
import {
  appendRateObservation,
  attributeUsage,
  projectExhaustion,
  type RateObservation,
  type UsageEntry,
} from "../agent-insight";
import { ATTENTION_PRIORITY } from "./attention";
import {
  ArtifactCache,
  mergeArtifactHistory,
  type ArtifactCacheStore,
} from "./artifact-cache";
import { JsonlSessionStore } from "./jsonl-session-store";
import {
  RateLimitCache,
  type RateLimitCacheStore,
} from "./rate-limit-cache";

const ACTIVE_MODES = new Set(["thinking", "working", "waiting"]);
// A single tool call can run for a long time without appending anything to the
// rollout — a build, a test suite, a sleep. `updatedAt` only tracks the last
// written record, so a short cutoff makes a healthy session blink out of the
// notch and back in when the output finally lands. This window only has to be
// tight enough to retire rollouts that died mid-turn.
const ACTIVE_MAX_AGE_MS = 45 * 60_000;
const ATTENTION_MAX_AGE_MS = 24 * 60 * 60_000;
const SNAPSHOT_ARTIFACT_LIMIT = 20;
const ARTIFACT_SAVE_INTERVAL_MS = 30_000;
const RATE_WITHOUT_RESET_MAX_AGE_MS = 10 * 60_000;
const WEEK_MINUTES = 7 * 24 * 60;
// One ring per bucket id, each capped by the insight module. The map itself is
// capped too: a renamed or per-model bucket must not leak a new key forever.
const MAX_RATE_HISTORY_IDS = 12;
const USAGE_WINDOW_MS = 24 * 60 * 60_000;
const USAGE_SLICE_LIMIT = 6;
const DELIVERABLE_EXTENSIONS = new Set([
  ".7z", ".appx", ".csv", ".doc", ".docx", ".exe", ".gif", ".gz", ".htm", ".html",
  ".hwp", ".hwpx", ".jpeg", ".jpg", ".json", ".md", ".mov", ".mp3", ".mp4", ".msi",
  ".pdf", ".png", ".ppt", ".pptx", ".svg", ".tar", ".tsv", ".txt", ".wav", ".webm",
  ".webp", ".xls", ".xlsx", ".zip",
]);

export interface CodexControlTarget {
  sessionId: string;
  threadId: string;
  rolloutPath: string;
  mode: SessionProgress["mode"];
  model: string | null;
  effort: string | null;
  updatedAt: number;
}

export function resolveSessionAccess(sessions: SessionProgress[]): SessionProgress[] {
  const byId = new Map(sessions.map((session) => [session.threadId, session]));

  function openTarget(session: SessionProgress, visited = new Set<string>()): string | null {
    if (visited.has(session.threadId)) return null;
    visited.add(session.threadId);
    if (session.origin === "desktop") return session.threadId;
    if (session.origin !== "subagent" || !session.parentThreadId) return null;
    const parent = byId.get(session.parentThreadId);
    return parent ? openTarget(parent, visited) : null;
  }

  return sessions.map((session) => {
    const openThreadId = openTarget(session);
    const access =
      openThreadId === session.threadId ? "direct" : openThreadId ? "parent" : "localOnly";
    return {
      ...session,
      access,
      openThreadId,
      attention: session.attention
        ? { ...session.attention, openThreadId }
        : null,
    };
  });
}

function sessionPriority(session: SessionProgress): number {
  const attention = session.attention ? ATTENTION_PRIORITY[session.attention.kind] * 1_000_000 : 0;
  const active = ACTIVE_MODES.has(session.mode) ? 100_000 : 0;
  return attention + active + session.updatedAt / 10_000_000_000;
}

function isSubtaskSession(session: SessionProgress): boolean {
  return session.origin === "subagent" || session.parentThreadId !== null;
}

function rootSession(
  session: SessionProgress,
  byId: Map<string, SessionProgress>,
): SessionProgress | null {
  let current = session;
  const visited = new Set<string>();
  while (isSubtaskSession(current)) {
    if (visited.has(current.threadId)) return null;
    visited.add(current.threadId);
    const parentId = current.openThreadId ?? current.parentThreadId;
    if (!parentId || parentId === current.threadId) return null;
    const parent = byId.get(parentId);
    if (!parent) return null;
    current = parent;
  }
  return current;
}

export function visibleSessions(sessions: SessionProgress[], now: number): SessionProgress[] {
  // A rollout that died without a completion event keeps its last active mode
  // forever, so both branches need an age cutoff to retire zombie sessions.
  const ranked = sessions
    .filter((session) =>
      ACTIVE_MODES.has(session.mode) && now - session.updatedAt <= ACTIVE_MAX_AGE_MS ||
      session.attention !== null && now - session.updatedAt <= ATTENTION_MAX_AGE_MS,
    )
    .sort((left, right) => sessionPriority(right) - sessionPriority(left));
  const byId = new Map(sessions.map((session) => [session.threadId, session]));
  const visible: SessionProgress[] = [];
  const seen = new Set<string>();
  const append = (session: SessionProgress): void => {
    if (seen.has(session.threadId) || visible.length >= 8) return;
    seen.add(session.threadId);
    visible.push(session);
  };

  for (const session of ranked) {
    if (visible.length >= 8) break;
    const root = isSubtaskSession(session) ? rootSession(session, byId) : null;
    const required = root && !seen.has(root.threadId) ? 2 : 1;
    if (visible.length + required > 8) continue;
    append(session);
    if (root) append(root);
  }
  return visible;
}

function normalizedArtifactPath(filePath: string): string {
  const normalized = path.resolve(filePath);
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

export function findAccessibleArtifact(
  artifacts: ArtifactView[],
  filePath: string,
): ArtifactView | null {
  if (!filePath.trim() || !path.isAbsolute(filePath)) return null;
  const requested = normalizedArtifactPath(filePath);
  return artifacts.find(
    (candidate) => candidate.exists && normalizedArtifactPath(candidate.path) === requested,
  ) ?? null;
}

// Size and sub-second timestamps are re-stated on every hydrate tick, so the
// ledger signature keeps only what a real file change moves.
function artifactHistorySignature(artifacts: ArtifactView[]): string {
  return JSON.stringify(
    artifacts.map((artifact) => [
      artifact.path,
      Math.floor(artifact.updatedAt / 1_000),
      artifact.exists,
    ]),
  );
}

function snapshotSignature(snapshot: NotchSnapshot): string {
  return JSON.stringify({ ...snapshot, elapsedMs: 0, updatedAt: 0 });
}

function artifactPathKey(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

export function eligibleArtifactObservations(
  retained: ArtifactView[],
  observed: ArtifactView[],
): ArtifactView[] {
  const knownPaths = new Set(retained.map((artifact) => artifactPathKey(artifact.path)));
  return observed.filter((artifact) =>
    artifact.source === "declared" ||
    artifact.source === "created" && DELIVERABLE_EXTENSIONS.has(path.extname(artifact.path).toLowerCase()) ||
    knownPaths.has(artifactPathKey(artifact.path)),
  );
}

function explicitModelId(value: string): string | null {
  const normalized = value.toLowerCase().replace(/[\s_]+/g, "-");
  const match = normalized.match(/gpt-?(\d+(?:\.\d+)?)(?:-codex)?(?:-([a-z][a-z0-9]*))?/u);
  if (!match?.[1]) return null;
  return `gpt-${match[1]}${match[2] ? `-${match[2]}` : ""}`;
}

export function selectRateLimitsForModel(
  rateLimits: RateLimitView[],
  model: string | null,
): RateLimitView[] {
  if (!rateLimits.length) return [];
  const generic = rateLimits.filter((rate) => explicitModelId(rate.label) === null);
  if (!model) return generic.length ? generic : rateLimits;
  const current = explicitModelId(model);
  if (!current) return generic;
  const exact = rateLimits.filter((rate) => explicitModelId(rate.label) === current);
  if (exact.length) return exact;
  const currentBase = current.match(/^gpt-\d+(?:\.\d+)?/u)?.[0] ?? current;
  const sameBase = rateLimits.filter((rate) => explicitModelId(rate.label) === currentBase);
  return sameBase.length ? sameBase : generic;
}

function ratePeriod(rate: RateLimitView): "weekly" | "session" {
  return rate.windowMinutes !== null && rate.windowMinutes >= WEEK_MINUTES || / · weekly$/iu.test(rate.label)
    ? "weekly"
    : "session";
}

export interface RateLimitSource {
  rateLimits: RateLimitView[];
  observedAt: number;
}

export function resolveStableRateLimits(
  sources: RateLimitSource[],
  model: string | null,
  now = Date.now(),
): RateLimitView[] {
  const resolved: RateLimitView[] = [];
  const seenPeriods = new Set<string>();
  for (const source of sources) {
    if (source.observedAt <= 0) continue;
    const active = source.rateLimits.filter((rate) =>
      rate.resetsAt !== null
        ? rate.resetsAt > now
        : now - source.observedAt <= RATE_WITHOUT_RESET_MAX_AGE_MS,
    );
    for (const rate of selectRateLimitsForModel(active, model)) {
      const period = ratePeriod(rate);
      if (seenPeriods.has(period)) continue;
      seenPeriods.add(period);
      resolved.push({ ...rate });
    }
  }
  return resolved;
}

/**
 * Codex never reports a subagent roster — every subtask is its own rollout — so
 * attribution is per session, and the label carries the provenance the roster
 * would otherwise have. The number itself is the rollout's own running total;
 * nothing is estimated here.
 */
export function codexUsageEntries(sessions: SessionProgress[], now: number): UsageEntry[] {
  const entries: UsageEntry[] = [];
  for (const session of sessions) {
    const tokens = session.tokensUsed;
    if (tokens === null || tokens <= 0) continue;
    if (now - session.updatedAt > USAGE_WINDOW_MS) continue;
    entries.push({
      label: session.origin === "subagent" ? `${session.title} · subtask` : session.title,
      tokens,
    });
  }
  return entries;
}

function latestRateLimits(
  snapshots: ReturnType<JsonlSessionStore["snapshots"]>,
  model: string | null,
): RateLimitView[] {
  const resolved: RateLimitView[] = [];
  const seenPeriods = new Set<string>();
  for (const entry of snapshots) {
    const selected = selectRateLimitsForModel(entry.rateLimits, model);
    for (const rate of selected) {
      const period = ratePeriod(rate);
      if (seenPeriods.has(period)) continue;
      seenPeriods.add(period);
      resolved.push(rate);
    }
    if (seenPeriods.size >= 2) break;
  }
  return resolved;
}

export class CodexService extends EventEmitter {
  readonly #store: JsonlSessionStore;
  readonly #rateCache: RateLimitCacheStore;
  readonly #artifactCache: ArtifactCacheStore;
  #snapshot: NotchSnapshot = emptySnapshot("codex");
  #snapshotSignature = "";
  // Whether Codex has ever run on this machine. The directory is probed once at
  // construction — a per-tick stat would buy nothing — and any observed rollout
  // promotes it, which covers a first install made while the notch was running.
  #present = false;
  #ticker: NodeJS.Timeout | null = null;
  #liveRateLimits: RateLimitView[] = [];
  #liveRateLimitsAt = 0;
  #cachedRateLimits: RateLimitView[] = [];
  #cachedRateLimitsAt = 0;
  readonly #rateHistory = new Map<string, RateObservation[]>();
  #artifacts: ArtifactView[] = [];
  #artifactSaveTimer: NodeJS.Timeout | null = null;
  #artifactSaveDirty = false;

  constructor(
    store = new JsonlSessionStore(),
    rateCache: RateLimitCacheStore = new RateLimitCache(),
    artifactCache: ArtifactCacheStore = new ArtifactCache(),
  ) {
    super();
    this.#store = store;
    this.#rateCache = rateCache;
    this.#artifactCache = artifactCache;
    this.#present = existsSync(this.#store.root);
    this.#snapshot = { ...this.#snapshot, present: this.#present };
    this.#artifacts = this.#artifactCache.load();
    const cached = this.#rateCache.load();
    if (cached) {
      this.#cachedRateLimits = cached.rateLimits.map((rate) => ({ ...rate }));
      this.#cachedRateLimitsAt = cached.observedAt;
    }
    this.#store.on("change", () => this.#rebuild());
  }

  start(): void {
    this.#store.start();
    this.#ticker = setInterval(() => this.#rebuild(), 1_000);
  }

  stop(): void {
    this.#store.stop();
    if (this.#ticker) clearInterval(this.#ticker);
    this.#ticker = null;
    this.#flushArtifactCache();
  }

  snapshot(): NotchSnapshot {
    return this.#snapshot;
  }

  artifact(filePath: string): ArtifactView | null {
    // The snapshot only carries the newest slice to keep the IPC payload small.
    // Open/reveal must still resolve against the full ledger, otherwise an
    // artifact scrolling out of the slice also loses its allow-list entry.
    return findAccessibleArtifact(this.#artifacts, filePath);
  }

  setLiveRateLimits(rateLimits: RateLimitView[], observedAt = Date.now()): void {
    this.#liveRateLimits = rateLimits.map((rate) => ({ ...rate }));
    this.#liveRateLimitsAt = observedAt;
    this.#rebuild();
  }

  controlTarget(sessionId: string): CodexControlTarget | null {
    const selected = this.#snapshot.sessions.find((session) => session.threadId === sessionId);
    if (!selected?.openThreadId) return null;
    const stored = this.#store.controlTarget(selected.openThreadId);
    if (!stored) return null;
    return {
      sessionId,
      threadId: stored.session.threadId,
      rolloutPath: stored.rolloutPath,
      mode: stored.session.mode,
      model: stored.session.model,
      effort: stored.session.effort,
      updatedAt: stored.session.updatedAt,
    };
  }

  #rememberWeeklyRates(rateLimits: RateLimitView[], observedAt: number): void {
    const weekly = rateLimits.filter((rate) =>
      ratePeriod(rate) === "weekly" && rate.resetsAt !== null && rate.resetsAt > observedAt,
    );
    if (!weekly.length) return;
    const nextSignature = JSON.stringify(weekly);
    const cachedSignature = JSON.stringify(this.#cachedRateLimits);
    if (nextSignature === cachedSignature) return;
    this.#cachedRateLimits = weekly.map((rate) => ({ ...rate }));
    this.#cachedRateLimitsAt = observedAt;
    this.#rateCache.save({
      observedAt,
      rateLimits: this.#cachedRateLimits,
    });
  }

  /**
   * Only freshly observed limits are recorded. The disk cache replays a weekly
   * bucket with the timestamp of *this* run, so folding it in would flatten the
   * slope with a reading that was never taken now.
   */
  #recordRateHistory(rateLimits: RateLimitView[], observedAt: number): void {
    for (const rate of rateLimits) {
      const history = this.#rateHistory.get(rate.id);
      const next = appendRateObservation(history ?? [], {
        observedAt,
        remainingPercent: rate.remainingPercent,
      });
      if (history && next === history) continue;
      if (!history && this.#rateHistory.size >= MAX_RATE_HISTORY_IDS) {
        const oldest = this.#rateHistory.keys().next();
        if (!oldest.done) this.#rateHistory.delete(oldest.value);
      }
      this.#rateHistory.set(rate.id, next);
    }
  }

  #withExhaustion(rate: RateLimitView, now: number): RateLimitView {
    const exhaustsAt = projectExhaustion(this.#rateHistory.get(rate.id) ?? [], now, rate.resetsAt);
    return exhaustsAt === null ? rate : { ...rate, exhaustsAt };
  }

  // Ledger writes are coalesced into one disk hit per interval; a pending write
  // is flushed by stop() so a quit never loses the newest artifacts.
  #scheduleArtifactSave(): void {
    this.#artifactSaveDirty = true;
    if (this.#artifactSaveTimer) return;
    this.#artifactSaveTimer = setTimeout(() => {
      this.#artifactSaveTimer = null;
      this.#flushArtifactCache();
    }, ARTIFACT_SAVE_INTERVAL_MS);
  }

  #flushArtifactCache(): void {
    if (this.#artifactSaveTimer) clearTimeout(this.#artifactSaveTimer);
    this.#artifactSaveTimer = null;
    if (!this.#artifactSaveDirty) return;
    this.#artifactSaveDirty = false;
    this.#artifactCache.save(this.#artifacts);
  }

  #rebuild(): void {
    const now = Date.now();
    const parsed = this.#store.snapshots();
    if (parsed.length) this.#present = true;
    const resolvedSessions = resolveSessionAccess(parsed.map((entry) => entry.session));
    const observedArtifacts = eligibleArtifactObservations(
      this.#artifacts,
      resolvedSessions.flatMap((session) => session.artifacts),
    );
    const nextArtifacts = mergeArtifactHistory(this.#artifacts, observedArtifacts);
    if (artifactHistorySignature(nextArtifacts) !== artifactHistorySignature(this.#artifacts)) {
      this.#artifacts = nextArtifacts;
      this.#scheduleArtifactSave();
    }
    const sessions = visibleSessions(
      resolvedSessions,
      now,
    );
    const primary = sessions[0] ?? null;
    const rateModel = primary?.model ?? resolvedSessions[0]?.model ?? null;
    const parsedRateLimits = latestRateLimits(parsed, rateModel);
    const freshRateLimits = resolveStableRateLimits([
      { rateLimits: this.#liveRateLimits, observedAt: this.#liveRateLimitsAt },
      { rateLimits: parsedRateLimits, observedAt: now },
    ], rateModel, now);
    this.#rememberWeeklyRates(freshRateLimits, now);
    this.#recordRateHistory(freshRateLimits, now);
    const rateLimits = resolveStableRateLimits([
      { rateLimits: this.#liveRateLimits, observedAt: this.#liveRateLimitsAt },
      { rateLimits: parsedRateLimits, observedAt: now },
      { rateLimits: this.#cachedRateLimits, observedAt: this.#cachedRateLimitsAt },
    ], rateModel, now).map((rate) => this.#withExhaustion(rate, now));
    const usage = attributeUsage(codexUsageEntries(resolvedSessions, now), USAGE_SLICE_LIMIT);
    // The ledger is already ordered by updatedAt, and the notch only draws a
    // list, so the snapshot carries the newest entries instead of the history.
    const artifacts = this.#artifacts.slice(0, SNAPSHOT_ARTIFACT_LIMIT);
    const next: NotchSnapshot = primary
      ? {
          vendor: "codex",
          present: this.#present,
          connected: true,
          primarySessionId: primary.threadId,
          mode: primary.mode,
          phase: primary.phase,
          detail: primary.detail,
          elapsedMs: primary.startedAt ? Math.max(0, now - primary.startedAt) : 0,
          attention: primary.attention,
          sessions,
          artifacts,
          rateLimits,
          usage,
          updatedAt: now,
        }
      : {
          ...emptySnapshot("codex"),
          present: this.#present,
          connected: parsed.length > 0,
          artifacts,
          rateLimits,
          usage,
          updatedAt: now,
        };

    this.#snapshot = next;
    const signature = snapshotSignature(next);
    const changed = signature !== this.#snapshotSignature;
    this.#snapshotSignature = signature;
    // A live session animates elapsedMs, so it emits on every tick; a fully
    // idle notch emits only when the snapshot content itself changes.
    const live = sessions.some(
      (session) => ACTIVE_MODES.has(session.mode) || session.attention !== null,
    );
    if (live || changed) this.emit("snapshot", next);
  }
}
