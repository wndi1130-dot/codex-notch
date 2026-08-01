import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { app, Notification } from "electron";
import type { AttentionRequest, NotchSnapshot, RateLimitView } from "../shared/contracts";

const STATE_VERSION = 1;
const STATE_FILE = "notification-state.json";
const ATTENTION_MAX_AGE_MS = 10 * 60 * 1_000;
const ATTENTION_TTL_MS = 24 * 60 * 60 * 1_000;
const ATTENTION_SIGNATURE_WINDOW_MS = 30 * 60 * 1_000;
const ATTENTION_LIMIT = 500;
const RATE_COOLDOWN_MS = 15 * 60 * 1_000;
const RESET_MAX_DELAY_MS = 7 * 24 * 60 * 60 * 1_000;
const PERSIST_DEBOUNCE_MS = 2_000;

export type RateBand = "normal" | "low" | "critical" | "refilled";

// Asymmetric hysteresis: a band is entered at `enter` and only released once the
// value clears `release`, so a percentage resting on a threshold cannot re-fire
// on every 1Hz snapshot.
const RATE_BANDS = {
  critical: { enter: 10, release: 16 },
  low: { enter: 20, release: 28 },
  refilled: { enter: 90, release: 70 },
} as const;

// Escalation order, with "refilled" as the recovered end of the scale.
const BAND_RANK: Record<RateBand, number> = { refilled: 0, normal: 1, low: 2, critical: 3 };

const BAND_MESSAGES: Record<RateBand, string | null> = {
  normal: null,
  low: "20% 남음",
  critical: "10% 남음",
  refilled: "한도 충전 완료",
};

interface RateState {
  band: RateBand;
  label: string;
  notifiedAt: number;
}

interface ResetTimer {
  resetsAt: number;
  timer: NodeJS.Timeout;
}

export function nextRateBand(current: RateBand, remainingPercent: number): RateBand {
  if (current === "critical" && remainingPercent < RATE_BANDS.critical.release) return "critical";
  if (current === "refilled" && remainingPercent > RATE_BANDS.refilled.release) return "refilled";
  if (current === "low" && remainingPercent < RATE_BANDS.low.release) {
    return remainingPercent <= RATE_BANDS.critical.enter ? "critical" : "low";
  }
  if (remainingPercent <= RATE_BANDS.critical.enter) return "critical";
  if (remainingPercent <= RATE_BANDS.low.enter) return "low";
  if (remainingPercent >= RATE_BANDS.refilled.enter) return "refilled";
  return "normal";
}

export function shouldAnnounceBand(previous: RateBand, next: RateBand): boolean {
  // "normal" has no message, and stamping the cooldown for a silent transition
  // would swallow the next real warning.
  if (previous === next || next === "normal") return false;
  // Only escalation is announced, so a single tick that drops from 60% to 5%
  // reports "critical" once instead of low plus critical, and a recovery from
  // critical back to low stays quiet. A refill is the one improvement worth a
  // notification.
  return next === "refilled" || BAND_RANK[next] > BAND_RANK[previous];
}

function attentionSignature(attention: AttentionRequest): string {
  // jsonl-session-store falls back to a file-mtime timestamp when a tool call
  // carries no call id, so the same request can reappear under a fresh id on
  // every poll. The stable fields become a secondary dedupe key; detail is part
  // of the hash because label is derived from kind alone and would otherwise
  // collapse every approval in a thread into one.
  return createHash("sha1")
    .update([attention.threadId, attention.kind, attention.label, attention.detail ?? ""].join("\u0000"))
    .digest("hex")
    .slice(0, 16);
}

function defaultStatePath(): string | null {
  try {
    return path.join(app.getPath("userData"), STATE_FILE);
  } catch {
    // Outside a running Electron app the notifier keeps its state in memory only.
    return null;
  }
}

export class NotchNotifier {
  readonly #openThread: (threadId: string) => void;
  readonly #statePath: string | null;
  readonly #rates = new Map<string, RateState>();
  readonly #resetTimers = new Map<string, ResetTimer>();
  readonly #attention = new Map<string, number>();
  #initialized = false;
  #restored = false;
  #persistTimer: NodeJS.Timeout | null = null;
  #persistQueue: Promise<void> = Promise.resolve();

  constructor(openThread: (threadId: string) => void, statePath = defaultStatePath()) {
    this.#openThread = openThread;
    this.#statePath = statePath;
    void this.#restore();
  }

  handle(snapshot: NotchSnapshot): void {
    const now = Date.now();
    this.#handleAttention(snapshot.attention, now);
    for (const rate of snapshot.rateLimits) this.#handleRate(rate, now);
    this.#initialized = true;
  }

  dispose(): void {
    for (const entry of this.#resetTimers.values()) clearTimeout(entry.timer);
    this.#resetTimers.clear();
    if (!this.#persistTimer) return;
    clearTimeout(this.#persistTimer);
    this.#persistTimer = null;
    this.#persistNow();
  }

  #handleAttention(attention: AttentionRequest | null, now: number): void {
    if (!attention) return;
    const idKey = `id:${attention.id}`;
    const signatureKey = `sig:${attentionSignature(attention)}`;
    const signatureSeenAt = this.#attention.get(signatureKey);
    const known =
      this.#attention.has(idKey) ||
      (signatureSeenAt !== undefined && now - signatureSeenAt < ATTENTION_SIGNATURE_WINDOW_MS);
    this.#remember(idKey, now);
    this.#remember(signatureKey, now);
    if (known) return;
    // Absorb the whole first snapshot, and anything Codex raised long before it,
    // so a restart never replays approval requests the user has already seen.
    if (!this.#initialized || !this.#restored) return;
    if (now - attention.createdAt > ATTENTION_MAX_AGE_MS) return;

    const notification = new Notification({
      title: attention.label,
      body:
        attention.detail ??
        (attention.openThreadId
          ? "Codex에서 응답이 필요합니다. 클릭하면 작업을 엽니다."
          : "외부 Codex 세션에서 응답이 필요합니다. 노치에서 로컬 미리보기를 확인하세요."),
      silent: false,
    });
    if (attention.openThreadId) {
      notification.on("click", () => this.#openThread(attention.openThreadId!));
    }
    notification.show();
  }

  #handleRate(rate: RateLimitView, now: number): void {
    const previous = this.#rates.get(rate.id);
    if (!previous) {
      // Seed the band on first sight; the current level is not news.
      this.#rates.set(rate.id, {
        band: nextRateBand("normal", rate.remainingPercent),
        label: rate.label,
        notifiedAt: 0,
      });
    } else {
      previous.label = rate.label;
      this.#applyBand(rate.id, nextRateBand(previous.band, rate.remainingPercent), rate.remainingPercent, now);
    }
    this.#scheduleReset(rate, now);
  }

  #applyBand(id: string, next: RateBand, remainingPercent: number | null, now: number): void {
    const state = this.#rates.get(id);
    if (!state || state.band === next) return;
    const announce = shouldAnnounceBand(state.band, next);
    if (!announce) {
      state.band = next;
      return;
    }
    // Hold the band back while the cooldown runs. Committing it here would turn
    // the cooldown into a permanent drop: the next tick would see band === next
    // and return early, so a 20% warning followed by a fall to 10% inside the
    // window would silently lose the more urgent message.
    if (now - state.notifiedAt < RATE_COOLDOWN_MS) return;
    state.band = next;
    state.notifiedAt = now;
    this.#showRateNotification(state.label, next, remainingPercent);
  }

  #scheduleReset(rate: RateLimitView, now: number): void {
    const existing = this.#resetTimers.get(rate.id);
    if (existing && existing.resetsAt === rate.resetsAt) return;
    if (existing) {
      clearTimeout(existing.timer);
      this.#resetTimers.delete(rate.id);
    }
    if (rate.resetsAt === null) return;
    const delay = rate.resetsAt - now;
    if (delay <= 0 || delay > RESET_MAX_DELAY_MS) return;
    const timer = setTimeout(() => {
      this.#resetTimers.delete(rate.id);
      // The refilled band owns the message; the timer only reports that the
      // window rolled over, which keeps one notification path for the refill.
      this.#applyBand(rate.id, "refilled", null, Date.now());
    }, delay);
    this.#resetTimers.set(rate.id, { resetsAt: rate.resetsAt, timer });
  }

  #showRateNotification(label: string, band: RateBand, remainingPercent: number | null): void {
    const message = BAND_MESSAGES[band];
    if (!message) return;
    new Notification({
      title: `Codex · ${message}`,
      body:
        remainingPercent === null
          ? `${label} 한도를 다시 사용할 수 있습니다.`
          : `${label}: ${Math.round(remainingPercent)}% 남음`,
    }).show();
  }

  #remember(key: string, now: number): void {
    const known = this.#attention.has(key);
    // Map.set keeps the original position for a known key, so insertion order
    // stays first-seen order and the ceiling below evicts FIFO.
    this.#attention.set(key, now);
    if (known) return;
    this.#prune(now);
    this.#schedulePersist();
  }

  #prune(now: number): void {
    for (const [key, seenAt] of this.#attention) {
      if (now - seenAt > ATTENTION_TTL_MS) this.#attention.delete(key);
    }
    for (const key of this.#attention.keys()) {
      if (this.#attention.size <= ATTENTION_LIMIT) break;
      this.#attention.delete(key);
    }
  }

  async #restore(): Promise<void> {
    try {
      if (!this.#statePath) return;
      const payload: unknown = JSON.parse(await readFile(this.#statePath, "utf8"));
      const state = payload as { version?: unknown; entries?: unknown } | null;
      if (!state || state.version !== STATE_VERSION || !Array.isArray(state.entries)) return;
      const now = Date.now();
      for (const entry of state.entries) {
        if (!Array.isArray(entry)) continue;
        const [key, seenAt] = entry as [unknown, unknown];
        if (typeof key !== "string" || typeof seenAt !== "number") continue;
        if (now - seenAt > ATTENTION_TTL_MS || this.#attention.has(key)) continue;
        this.#attention.set(key, seenAt);
      }
      this.#prune(now);
    } catch {
      // A missing or damaged state file costs at most one duplicate notification.
    } finally {
      this.#restored = true;
    }
  }

  #schedulePersist(): void {
    if (!this.#statePath || this.#persistTimer) return;
    // Debounced and off the notification path: the snapshot handler never waits
    // for disk.
    this.#persistTimer = setTimeout(() => {
      this.#persistTimer = null;
      this.#persistNow();
    }, PERSIST_DEBOUNCE_MS);
    this.#persistTimer.unref();
  }

  #persistNow(): void {
    const entries = [...this.#attention.entries()];
    this.#persistQueue = this.#persistQueue.then(() => this.#persist(entries)).catch(() => {});
  }

  async #persist(entries: Array<[string, number]>): Promise<void> {
    const filePath = this.#statePath;
    if (!filePath) return;
    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(temporaryPath, JSON.stringify({ version: STATE_VERSION, entries }), {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(temporaryPath, filePath);
    } catch {
      try {
        await rm(temporaryPath, { force: true });
      } catch {
        // Notification state is best-effort and must never take down the notch.
      }
    }
  }
}
