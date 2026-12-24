import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import { ClaudeUsageReader, selectClaudeRates } from "./claude-usage";
import { claudeAccountReader, type ClaudeAccountReader } from "./claude-account";
import path from "node:path";
import type {
  ArtifactView,
  NotchSnapshot,
  RateLimitView,
  SessionProgress,
  UsageStatus,
} from "../../shared/contracts";
import { emptySnapshot } from "../../shared/contracts";
import {
  appendRateObservation,
  attributeUsage,
  projectExhaustion,
  type RateObservation,
  type UsageEntry,
} from "../agent-insight";
import { ClaudeSessionStore } from "./claude-session-store";

const ACTIVE_MODES = new Set<SessionProgress["mode"]>(["thinking", "working", "waiting"]);
// A single tool call can run for a long time without appending to the transcript
// — a build, a test suite, a long agent. The cutoff only has to retire sessions
// that died mid-turn, since the registry already removes closed ones.
const ACTIVE_MAX_AGE_MS = 45 * 60_000;
const MAX_VISIBLE_SESSIONS = 8;
const SNAPSHOT_ARTIFACT_LIMIT = 20;
// Transcripts are re-read every 2s while the notch is open and every 5s while
// folded; the rebuild only has to keep pace with them.
const OPEN_POLL_INTERVAL_MS = 2_000;
const FOLDED_POLL_INTERVAL_MS = 5_000;
// Each probe spawns a CLI process that peaks near 450MB and runs 30s to 2min,
// so it runs rarely: the weekly figure the gauge shows barely moves in 20 min.
const USAGE_POLL_INTERVAL_MS = 20 * 60_000;
// Folded, the gauge is out of sight; limit notices only need rough currency.
const FOLDED_USAGE_POLL_INTERVAL_MS = 60 * 60_000;
// A failed probe otherwise leaves the gauge blank for a whole interval.
const USAGE_RETRY_MS = 3 * 60_000;
const MAX_RATE_HISTORY_IDS = 12;
// The `oauthAccount` block is only stat'ed until its stamp moves, so asking every
// fifth store poll (10s open, 25s folded) costs nothing and notices a switch while
// the user is still looking at the notch.
const ACCOUNT_CHECK_TICKS = 5;
const USAGE_WINDOW_MS = 24 * 60 * 60_000;
const USAGE_SLICE_LIMIT = 6;
/** The thread's own spend, as opposed to what it handed to a subagent. */
const MAIN_THREAD_LABEL = "본작업";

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

/**
 * Splits the recent spend into the thread's own tokens and one entry per finished
 * subagent type. A running subagent has not reported a total yet, so counting it
 * would mean inventing one; the thread's own figure already excludes subagent
 * turns, which are written as sidechain records the parser skips.
 */
export function claudeUsageEntries(sessions: SessionProgress[], now: number): UsageEntry[] {
  const entries: UsageEntry[] = [];
  for (const session of sessions) {
    if (now - session.updatedAt > USAGE_WINDOW_MS) continue;
    if (session.tokensUsed !== null && session.tokensUsed > 0) {
      entries.push({ label: MAIN_THREAD_LABEL, tokens: session.tokensUsed });
    }
    for (const agent of session.subagents) {
      if (agent.state !== "completed") continue;
      if (agent.totalTokens === null || agent.totalTokens <= 0) continue;
      if (agent.startedAt !== null && now - agent.startedAt > USAGE_WINDOW_MS) continue;
      entries.push({ label: agent.agentType, tokens: agent.totalTokens });
    }
  }
  return entries;
}

export interface CachedClaudeUsage {
  /** SHA-256 of the account these numbers were read for. */
  accountKey: string;
  observedAt: number;
  rateLimits: RateLimitView[];
}

export interface ClaudeUsageCacheStore {
  load(): CachedClaudeUsage | null;
  save(value: CachedClaudeUsage): void;
}

// Version 1 carried no account — nothing distinguished one login's weekly figure
// from the next one's, which is exactly how a switched account kept showing the
// previous number. It is ignored rather than migrated.
const CLAUDE_CACHE_VERSION = 2;

/**
 * The last good probe, so a restart shows a dimmed figure at once instead of a
 * blank gauge for the minute or two the first probe takes.
 */
export function claudeUsageCacheFile(
  filePath = path.join(
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"),
    "codex-notch",
    "claude-usage.json",
  ),
): ClaudeUsageCacheStore {
  return {
    load() {
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<CachedClaudeUsage> & {
          version?: unknown;
        };
        if (parsed.version !== CLAUDE_CACHE_VERSION) return null;
        if (typeof parsed.accountKey !== "string" || !parsed.accountKey) return null;
        if (typeof parsed.observedAt !== "number" || !Array.isArray(parsed.rateLimits)) return null;
        return {
          accountKey: parsed.accountKey,
          observedAt: parsed.observedAt,
          rateLimits: parsed.rateLimits,
        };
      } catch {
        return null;
      }
    },
    save(value) {
      if (!value.accountKey) return;
      try {
        mkdirSync(path.dirname(filePath), { recursive: true });
        const temporary = `${filePath}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify({ version: CLAUDE_CACHE_VERSION, ...value }), "utf8");
        renameSync(temporary, filePath);
      } catch {
        // A cache that cannot be written only costs the next restart its head start.
      }
    },
  };
}

const NO_USAGE_CACHE: ClaudeUsageCacheStore = { load: () => null, save: () => {} };

function currentRates(rates: RateLimitView[], now: number): RateLimitView[] {
  return rates.filter((rate) => rate.resetsAt === null || rate.resetsAt > now);
}

/**
 * The log is a diagnostic the user reads, not a place to write an account id: only
 * a short prefix of the hash is enough to tell two logins apart in a timeline.
 */
function describeAccount(key: string | null | undefined): string {
  if (key === undefined) return "unknown";
  if (key === null) return "none";
  return key.slice(0, 8);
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
  #usageGeneration = 0;
  #running = false;
  readonly #usagePollIntervalMs: number;
  readonly #foldedUsagePollIntervalMs: number;
  #folded = false;
  #lastUsageProbeAt = 0;
  readonly #storePollIntervalMs: number;
  readonly #foldedStorePollIntervalMs: number;
  readonly #rateHistory = new Map<string, RateObservation[]>();
  readonly #usageCache: ClaudeUsageCacheStore;
  #usageStatus: UsageStatus = { state: "checking", reason: null };
  readonly #usageRetryMs: number;
  #usageRetry: NodeJS.Timeout | null = null;
  readonly #usageLog: (line: string) => void;
  // Whose quota the numbers belong to. `undefined` until the config first names
  // an account; a cached value is only shown once it matches this.
  #accountKey: string | null | undefined = undefined;
  readonly #readAccount: ClaudeAccountReader;
  #accountTick = 0;

  constructor(
    store = new ClaudeSessionStore(),
    usage = new ClaudeUsageReader(),
    options: {
      usagePollIntervalMs?: number;
      foldedUsagePollIntervalMs?: number;
      storePollIntervalMs?: number;
      foldedStorePollIntervalMs?: number;
      usageCache?: ClaudeUsageCacheStore;
      usageRetryMs?: number;
      usageLog?: (line: string) => void;
      readAccount?: ClaudeAccountReader;
    } = {},
  ) {
    super();
    this.#usage = usage;
    this.#store = store;
    this.#usageCache = options.usageCache ?? NO_USAGE_CACHE;
    this.#usageRetryMs = options.usageRetryMs ?? USAGE_RETRY_MS;
    this.#usageLog = options.usageLog ?? (() => {});
    this.#readAccount = options.readAccount ?? claudeAccountReader();
    // The account is settled before the cache is read: a file written by a
    // different login must never be the first thing the gauge shows.
    this.#accountKey = this.#readAccount();
    const cached = this.#usageCache.load();
    // Parsed from disk, but only shown when it names this login.
    const cachedRates = cached && cached.accountKey === this.#accountKey
      ? currentRates(cached.rateLimits, Date.now())
      : [];
    if (cachedRates.length) {
      this.#rateLimits = cachedRates;
      this.#usageStatus = { state: "cached", reason: null };
    }
    this.#usagePollIntervalMs = options.usagePollIntervalMs ?? USAGE_POLL_INTERVAL_MS;
    this.#foldedUsagePollIntervalMs =
      options.foldedUsagePollIntervalMs ?? FOLDED_USAGE_POLL_INTERVAL_MS;
    this.#storePollIntervalMs = options.storePollIntervalMs ?? OPEN_POLL_INTERVAL_MS;
    this.#foldedStorePollIntervalMs = options.foldedStorePollIntervalMs ?? FOLDED_POLL_INTERVAL_MS;
    this.#present = existsSync(this.#store.projectsRoot);
    this.#store.on("change", () => this.#rebuild());
    // The very first state the window receives should already carry the figure.
    if (cachedRates.length) this.#rebuild();
  }

  /**
   * Spawning the CLI is expensive. Never do it unless the registry's latest completed
   * poll proves at least one Claude Code session is alive.
   */
  #refreshUsage(isRetry = false): void {
    if (!this.#running || this.#store.liveRegistryCount === 0) return;
    this.#lastUsageProbeAt = Date.now();
    const generation = this.#usageGeneration;
    const accountKey = this.#accountKey;
    void this.#usage.read(Date.now(), accountKey).then((rates) => {
      if (!this.#running || generation !== this.#usageGeneration || this.#store.liveRegistryCount === 0) {
        this.#usageLog(
          `discarded n=${rates.length} running=${this.#running} generation=${generation}/${this.#usageGeneration} live=${this.#store.liveRegistryCount}`,
        );
        return;
      }
      if (!rates.length) {
        // One retry per failure, never a chain: a second miss waits for the interval.
        if (!isRetry) this.#scheduleUsageRetry(generation);
        // Timed out, logged out or unparsable: keep the last figure, dimmed.
        this.#usageStatus = this.#rateLimits.length
          ? { state: "cached", reason: "Claude 사용량 조회가 끝나지 않았습니다" }
          : { state: "unavailable", reason: "Claude 사용량을 읽지 못했습니다" };
        this.#rebuild();
        return;
      }
      // The panel printed numbers, but the login may have changed while the CLI
      // was starting. Filing them under the previous account is exactly how a
      // switched login kept showing the old figure, so the switch wins: the
      // numbers are dropped and the next probe reads the account that is live now.
      this.#syncAccount();
      if (this.#accountKey !== accountKey) {
        this.#usageLog(
          `dropped n=${rates.length} account changed mid-probe ${describeAccount(accountKey)}->${describeAccount(this.#accountKey)}`,
        );
        this.#scheduleImmediateRefresh();
        this.#rebuild();
        return;
      }
      const observedAt = Date.now();
      this.#rateLimits = rates;
      this.#usageStatus = { state: "live", reason: null };
      this.#recordRateHistory(rates, observedAt);
      this.#usageCache.save({ accountKey: this.#accountKey ?? "", observedAt, rateLimits: rates });
      this.#rebuild();
    });
  }

  /**
   * Points the service at the login the CLI currently has. Returns true when the
   * account moved, in which case everything learned about the previous one — the
   * live figure, the disk cache, and the burn-rate history — is discarded rather
   * than carried across.
   */
  #syncAccount(): boolean {
    const next = this.#readAccount();
    // A null answer is never treated as a switch: the config file is briefly
    // unreadable while the CLI rewrites it, and a logout shows up as a probe that
    // returns no numbers, not as a different account.
    if (!next) return false;
    if (this.#accountKey === undefined) {
      this.#accountKey = next;
      return false;
    }
    if (this.#accountKey === next) return false;
    const previous = this.#accountKey;
    this.#accountKey = next;
    this.#rateLimits = [];
    this.#rateHistory.clear();
    // The status is not "cached": there is no figure for this login yet.
    this.#usageStatus = { state: "checking", reason: null };
    this.#usageLog(`account changed ${describeAccount(previous)}->${describeAccount(next)}`);
    return true;
  }

  /** A read is needed now: the account moved, so the old figure is gone. */
  #scheduleImmediateRefresh(): void {
    this.#clearUsageRetry();
    if (!this.#running || this.#store.liveRegistryCount === 0) return;
    this.#usageGeneration += 1;
    this.#refreshUsage(true);
    this.#scheduleUsageProbe();
  }

  #scheduleUsageRetry(generation: number): void {
    if (this.#usageRetry) return;
    this.#usageRetry = setTimeout(() => {
      this.#usageRetry = null;
      if (generation === this.#usageGeneration) this.#refreshUsage(true);
    }, this.#usageRetryMs);
    this.#usageRetry.unref?.();
  }

  #clearUsageRetry(): void {
    if (this.#usageRetry) clearTimeout(this.#usageRetry);
    this.#usageRetry = null;
  }

  /** Starts/stops quota probing as Claude Code itself appears/disappears. */
  #reconcileUsageProbe(): void {
    if (!this.#running || this.#store.liveRegistryCount === 0) {
      if (this.#usageTimer) clearInterval(this.#usageTimer);
      this.#usageTimer = null;
      this.#clearUsageRetry();
      // Any already-running probe belongs to the old liveness generation. Its CLI may
      // finish normally, but its result can no longer repaint the Notch.
      this.#usageGeneration += 1;
      return;
    }
    if (this.#usageTimer) return;
    this.#usageGeneration += 1;
    this.#refreshUsage();
    this.#scheduleUsageProbe();
  }

  #scheduleUsageProbe(): void {
    if (this.#usageTimer) clearInterval(this.#usageTimer);
    const interval = this.#folded ? this.#foldedUsagePollIntervalMs : this.#usagePollIntervalMs;
    this.#usageTimer = setInterval(() => this.#refreshUsage(), interval);
    this.#usageTimer.unref?.();
  }

  /** Folded, the gauge is out of sight, so quota probes slow down until it opens. */
  setFolded(folded: boolean): void {
    if (folded === this.#folded) return;
    this.#folded = folded;
    this.#store.setActiveInterval(this.#storePollMs());
    if (this.#ticker) this.#startTicker();
    if (!this.#usageTimer) return;
    // Opening after a long folded stretch should not show a gauge 20 minutes old.
    if (!folded && Date.now() - this.#lastUsageProbeAt >= this.#usagePollIntervalMs) {
      this.#refreshUsage();
    }
    this.#scheduleUsageProbe();
  }

  /**
   * The probe already runs on the insight module's sampling cadence, so every
   * successful read lands as one reading and the ring spans hours rather than
   * minutes. Both the ring and the number of tracked buckets are capped.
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

  #withExhaustion(rates: RateLimitView[], now: number): RateLimitView[] {
    return rates.map((rate) => {
      const exhaustsAt = projectExhaustion(this.#rateHistory.get(rate.id) ?? [], now, rate.resetsAt);
      return exhaustsAt === null ? rate : { ...rate, exhaustsAt };
    });
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#store.start(this.#storePollMs());
    this.#startTicker();
  }

  #storePollMs(): number {
    return this.#folded ? this.#foldedStorePollIntervalMs : this.#storePollIntervalMs;
  }

  #startTicker(): void {
    if (this.#ticker) clearInterval(this.#ticker);
    this.#ticker = setInterval(() => {
      // The account is checked on its own cadence: a switch has to clear the
      // previous login's figure even when no probe is due for another 20 minutes.
      this.#accountTick += 1;
      if (this.#accountTick % ACCOUNT_CHECK_TICKS === 0) {
        if (this.#syncAccount()) this.#scheduleImmediateRefresh();
      }
      this.#rebuild();
    }, this.#storePollMs());
    this.#ticker.unref?.();
  }

  stop(): void {
    this.#running = false;
    this.#usageGeneration += 1;
    this.#store.stop();
    if (this.#usageTimer) clearInterval(this.#usageTimer);
    this.#usageTimer = null;
    this.#clearUsageRetry();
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
    this.#reconcileUsageProbe();
    const now = Date.now();
    const parsed = this.#store.sessions();
    // Once Claude has been seen on the machine it stays present; before that the
    // check is cheap enough to repeat.
    if (!this.#present) this.#present = existsSync(this.#store.projectsRoot);
    const sessions = visibleClaudeSessions(parsed, now);
    const primary = sessions[0] ?? null;
    const artifacts = collectArtifacts(sessions);
    // Attribution spans every live session, not just the visible ones: a quota is
    // spent by all of them together.
    const usage = attributeUsage(claudeUsageEntries(parsed, now), USAGE_SLICE_LIMIT);
    // A cached week that has since reset is no figure at all; wait for the probe.
    const rates = currentRates(this.#rateLimits, now);
    const usageStatus: UsageStatus = !rates.length && this.#usageStatus.state === "cached"
      ? { state: "checking", reason: null }
      : { ...this.#usageStatus };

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
          rateLimits: this.#withExhaustion(selectClaudeRates(rates, primary.model), now),
          usageStatus,
          usage,
          updatedAt: now,
        }
      : {
          ...emptySnapshot("claude"),
          present: this.#present,
          connected: parsed.length > 0,
          artifacts,
          rateLimits: this.#withExhaustion(rates, now),
          usageStatus,
          usage,
          updatedAt: now,
        };

    this.#snapshot = next;
    const signature = snapshotSignature(next);
    const changed = signature !== this.#snapshotSignature;
    this.#snapshotSignature = signature;
    // Only content changes are pushed; the renderer ticks elapsed time itself.
    if (changed) this.emit("snapshot", next);
  }
}
