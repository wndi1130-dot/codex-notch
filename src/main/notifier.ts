import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { app, Notification } from "electron";
import type {
  AgentVendor,
  AttentionRequest,
  NotchSnapshot,
  RateLimitView,
  SessionProgress,
} from "../shared/contracts";
import { selectRateLimitsForModel } from "./codex/codex-service";

// v2 keys carry the vendor. v1 entries are dropped instead of reused, which
// costs at most one duplicate notification on the first run after an upgrade.
const STATE_VERSION = 2;
const STATE_FILE = "notification-state.json";
const ATTENTION_MAX_AGE_MS = 10 * 60 * 1_000;
const ATTENTION_TTL_MS = 24 * 60 * 60 * 1_000;
const ATTENTION_SIGNATURE_WINDOW_MS = 30 * 60 * 1_000;
const ATTENTION_LIMIT = 500;
const RATE_COOLDOWN_MS = 15 * 60 * 1_000;
const RESET_MAX_DELAY_MS = 7 * 24 * 60 * 60 * 1_000;
const PERSIST_DEBOUNCE_MS = 2_000;
// How long a session may write nothing before the silence is worth reporting.
const STALL_NOTICE_MS = 5 * 60 * 1_000;
const WEEKLY_WINDOW_MINUTES = 7 * 24 * 60;

const VENDOR_NAMES: Record<AgentVendor, string> = { codex: "Codex", claude: "Claude" };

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
  low: "한도 20% 남음",
  critical: "한도 10% 남음",
  refilled: "한도 충전 완료",
};

/** What the notifier hands to the presenter; the toast itself stays injectable. */
export interface NotifierToast {
  title: string;
  body: string;
  /** Set only when clicking the toast can open the session that raised it. */
  threadId: string | null;
}

export interface NotifierOptions {
  statePath?: string | null;
  /** Injection seam: tests collect toasts instead of showing them. */
  present?: (toast: NotifierToast) => void;
}

interface RateState {
  vendor: AgentVendor;
  band: RateBand;
  label: string;
  windowMinutes: number | null;
  notifiedAt: number;
}

interface StallState {
  /** The `stalledSince` value already reported, so one silence notifies once. */
  notifiedFor: number | null;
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

/**
 * Both agents share one notch, so every limit message names the one it is about:
 * "20% 남음" alone leaves the user guessing whose week is running out.
 */
export function rateNotificationTitle(
  vendor: AgentVendor,
  band: RateBand,
  windowMinutes: number | null,
): string | null {
  const message = BAND_MESSAGES[band];
  if (!message) return null;
  const window =
    windowMinutes === null ? "" : `${windowMinutes >= WEEKLY_WINDOW_MINUTES ? "주간" : "세션"} `;
  return `${VENDOR_NAMES[vendor]} ${window}${message}`;
}

/**
 * Silence is the only thing observed here. The local records show a tool call
 * with nothing after it, which is not evidence that the agent is waiting for an
 * approval, so the wording must not claim it is.
 */
export function stallNotificationBody(
  vendor: AgentVendor,
  silentMs: number,
  label: string,
): string {
  const minutes = Math.max(1, Math.floor(silentMs / 60_000));
  const sentence = `${VENDOR_NAMES[vendor]} 세션이 ${minutes}분째 조용합니다.`;
  return label ? `${label} — ${sentence}` : sentence;
}

function attentionSignature(vendor: AgentVendor, attention: AttentionRequest): string {
  // jsonl-session-store falls back to a file-mtime timestamp when a tool call
  // carries no call id, so the same request can reappear under a fresh id on
  // every poll. The stable fields become a secondary dedupe key; detail is part
  // of the hash because label is derived from kind alone and would otherwise
  // collapse every approval in a thread into one. The vendor joins them because
  // the two agents number their threads independently.
  return createHash("sha1")
    .update([vendor, attention.threadId, attention.kind, attention.label, attention.detail ?? ""].join("\x00"))
    .digest("hex")
    .slice(0, 16);
}

function sessionLabel(session: SessionProgress): string {
  return session.title.trim() || session.cwdLabel.trim();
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
  readonly #present: (toast: NotifierToast) => void;
  // Every map below is keyed by `${vendor}:...`: the two agents mint ids in
  // separate namespaces, so an unqualified key would let a Codex bucket and a
  // Claude bucket that happen to share an id overwrite each other's band.
  readonly #rates = new Map<string, RateState>();
  readonly #resetTimers = new Map<string, ResetTimer>();
  readonly #stalls = new Map<string, StallState>();
  readonly #attention = new Map<string, number>();
  readonly #seen = new Set<AgentVendor>();
  #quietUntil: number | null = null;
  #restored = false;
  #persistTimer: NodeJS.Timeout | null = null;
  #persistQueue: Promise<void> = Promise.resolve();

  constructor(openThread: (threadId: string) => void, options: NotifierOptions = {}) {
    this.#openThread = openThread;
    this.#statePath = options.statePath === undefined ? defaultStatePath() : options.statePath;
    this.#present = options.present ?? ((toast) => this.#showNotification(toast));
    void this.#restore();
  }

  handle(snapshot: NotchSnapshot, now = Date.now()): void {
    this.#handleAttention(snapshot.vendor, snapshot.attention, now);
    // Codex now publishes model-specific buckets too; toasts stay on the general limit.
    for (const rate of selectRateLimitsForModel(snapshot.rateLimits, null)) {
      this.#handleRate(snapshot.vendor, rate, now);
    }
    this.#handleStalls(snapshot, now);
    this.#seen.add(snapshot.vendor);
  }

  /**
   * Suppress toasts until `quietUntil`. State keeps advancing while quiet — see
   * `#notify` for why that is not the same thing as the rate cooldown.
   */
  setQuietUntil(quietUntil: number | null): void {
    this.#quietUntil = quietUntil !== null && Number.isFinite(quietUntil) ? quietUntil : null;
  }

  dispose(): void {
    for (const entry of this.#resetTimers.values()) clearTimeout(entry.timer);
    this.#resetTimers.clear();
    if (!this.#persistTimer) return;
    clearTimeout(this.#persistTimer);
    this.#persistTimer = null;
    this.#persistNow();
  }

  #handleAttention(vendor: AgentVendor, attention: AttentionRequest | null, now: number): void {
    if (!attention) return;
    const idKey = `id:${vendor}:${attention.id}`;
    const signatureKey = `sig:${attentionSignature(vendor, attention)}`;
    const signatureSeenAt = this.#attention.get(signatureKey);
    const known =
      this.#attention.has(idKey) ||
      (signatureSeenAt !== undefined && now - signatureSeenAt < ATTENTION_SIGNATURE_WINDOW_MS);
    this.#remember(idKey, now);
    this.#remember(signatureKey, now);
    if (known) return;
    // Absorb the whole first snapshot of each agent, and anything raised long
    // before it, so a restart never replays approval requests already seen.
    if (!this.#seen.has(vendor) || !this.#restored) return;
    if (now - attention.createdAt > ATTENTION_MAX_AGE_MS) return;

    const name = VENDOR_NAMES[vendor];
    this.#notify(
      {
        title: `${name} · ${attention.label}`,
        body:
          attention.detail ??
          (attention.openThreadId
            ? `${name}에서 응답이 필요합니다. 클릭하면 작업을 엽니다.`
            : `외부 ${name} 세션에서 응답이 필요합니다. 노치에서 로컬 미리보기를 확인하세요.`),
        threadId: attention.openThreadId ?? null,
      },
      now,
    );
  }

  #handleRate(vendor: AgentVendor, rate: RateLimitView, now: number): void {
    const key = `${vendor}:${rate.id}`;
    const previous = this.#rates.get(key);
    if (!previous) {
      // Seed the band on first sight; the current level is not news.
      this.#rates.set(key, {
        vendor,
        band: nextRateBand("normal", rate.remainingPercent),
        label: rate.label,
        windowMinutes: rate.windowMinutes,
        notifiedAt: 0,
      });
    } else {
      previous.label = rate.label;
      previous.windowMinutes = rate.windowMinutes;
      this.#applyBand(key, nextRateBand(previous.band, rate.remainingPercent), rate.remainingPercent, now);
    }
    this.#scheduleReset(vendor, rate, now);
  }

  #applyBand(key: string, next: RateBand, remainingPercent: number | null, now: number): void {
    const state = this.#rates.get(key);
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
    // Quiet hours are the opposite case: the band is committed and only the
    // toast is dropped, so `notifiedAt` moves only when something was shown.
    if (this.#showRateNotification(state, next, remainingPercent, now)) state.notifiedAt = now;
  }

  #scheduleReset(vendor: AgentVendor, rate: RateLimitView, now: number): void {
    const key = `${vendor}:${rate.id}`;
    const existing = this.#resetTimers.get(key);
    if (existing && existing.resetsAt === rate.resetsAt) return;
    if (existing) {
      clearTimeout(existing.timer);
      this.#resetTimers.delete(key);
    }
    if (rate.resetsAt === null) return;
    const delay = rate.resetsAt - now;
    if (delay <= 0 || delay > RESET_MAX_DELAY_MS) return;
    const timer = setTimeout(() => {
      this.#resetTimers.delete(key);
      // The refilled band owns the message; the timer only reports that the
      // window rolled over, which keeps one notification path for the refill.
      this.#applyBand(key, "refilled", null, Date.now());
    }, delay);
    this.#resetTimers.set(key, { resetsAt: rate.resetsAt, timer });
  }

  #showRateNotification(
    state: RateState,
    band: RateBand,
    remainingPercent: number | null,
    now: number,
  ): boolean {
    const title = rateNotificationTitle(state.vendor, band, state.windowMinutes);
    if (!title) return false;
    return this.#notify(
      {
        title,
        body:
          remainingPercent === null
            ? `${state.label} 한도를 다시 사용할 수 있습니다.`
            : `${state.label}: ${Math.round(remainingPercent)}% 남음`,
        threadId: null,
      },
      now,
    );
  }

  #handleStalls(snapshot: NotchSnapshot, now: number): void {
    const vendor = snapshot.vendor;
    const live = new Set<string>();
    for (const session of snapshot.sessions) {
      const key = `${vendor}:${session.threadId}`;
      live.add(key);
      let state = this.#stalls.get(key);
      if (!state) {
        state = { notifiedFor: null };
        this.#stalls.set(key, state);
      }
      const since = session.stalledSince;
      // Work resumed, so the next silence is a new episode and rearms the notice.
      if (since === null) {
        state.notifiedFor = null;
        continue;
      }
      if (state.notifiedFor === since) continue;
      if (now - since < STALL_NOTICE_MS) continue;
      state.notifiedFor = since;
      // An attention request already named what the session wants and says more
      // than silence does, so it wins and this episode passes without a toast.
      if (session.attention || snapshot.attention?.threadId === session.threadId) continue;
      // A restart finds long-dead sessions still marked stalled; absorb them
      // with the agent's first snapshot instead of announcing a backlog.
      if (!this.#seen.has(vendor)) continue;
      this.#notify(
        {
          title: `${VENDOR_NAMES[vendor]} · 조용한 세션`,
          body: stallNotificationBody(vendor, now - since, sessionLabel(session)),
          threadId: session.openThreadId,
        },
        now,
      );
    }
    for (const key of this.#stalls.keys()) {
      if (key.startsWith(`${vendor}:`) && !live.has(key)) this.#stalls.delete(key);
    }
  }

  /**
   * The one place a toast is emitted, and the only place quiet hours apply.
   *
   * Quiet hours are deliberately not a cooldown. The rate cooldown returns
   * before the band is committed, so the transition is still pending and the
   * message is still owed. Quiet hours let every transition commit and drop only
   * the toast, which is what keeps a band that passed while muted from being
   * announced again once the mute expires.
   */
  #notify(toast: NotifierToast, now: number): boolean {
    if (this.#quietUntil !== null && now < this.#quietUntil) return false;
    this.#present(toast);
    return true;
  }

  #showNotification(toast: NotifierToast): void {
    const notification = new Notification({ title: toast.title, body: toast.body, silent: false });
    const threadId = toast.threadId;
    if (threadId) notification.on("click", () => this.#openThread(threadId));
    notification.show();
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
