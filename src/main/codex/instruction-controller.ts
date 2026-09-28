import { EventEmitter } from "node:events";
import type {
  InstructionRequest,
  InstructionResult,
  InstructionStatus,
  ModelOption,
  NotchMode,
} from "../../shared/contracts";
import {
  AppServerClient,
  type AppServerTurnStatus,
  type UsageRead,
  type UsageRefreshReason,
} from "./app-server-client";
import { CodexService, type CodexControlTarget } from "./codex-service";
import { RateLimitCache, type RateLimitCacheStore } from "./rate-limit-cache";

const ACTIVE_MODES = new Set<NotchMode>(["thinking", "working", "waiting"]);
const SETTLE_MS = 1_500;
const MAX_INSTRUCTION_LENGTH = 1_200;
const MODEL_CACHE_MS = 5 * 60_000;
const RATE_LIMIT_POLL_MS = 5 * 60_000;
// Usage moves only when Codex runs, and every local Codex turn is already a
// rollout hint. The slow floor only catches use from other devices.
const USAGE_SAFETY_READ_MS = 30 * 60_000;
// A read slightly after the window resets, so the gauge refills instead of emptying.
const RESET_READ_DELAY_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;

interface QueuedInstruction {
  request: InstructionRequest;
  targetThreadId: string;
}

export function shouldQueueInstruction(target: CodexControlTarget, now = Date.now()): boolean {
  return ACTIVE_MODES.has(target.mode) || now - target.updatedAt < SETTLE_MS;
}

function statusFromTurn(status: AppServerTurnStatus): InstructionStatus {
  return {
    threadId: status.threadId,
    state: status.state,
    message: status.message,
    model: status.model,
    effort: status.effort,
    updatedAt: Date.now(),
  };
}

export class InstructionController extends EventEmitter {
  readonly #service: CodexService;
  readonly #client: AppServerClient;
  readonly #rateCache: RateLimitCacheStore;
  readonly #queued = new Map<string, QueuedInstruction>();
  readonly #dispatching = new Set<string>();
  readonly #runningThreads = new Set<string>();
  #models: ModelOption[] = [];
  #modelsAt = 0;
  #backendActive = false;
  #idleTimer: NodeJS.Timeout | null = null;
  readonly #idleSuspendMs: number;
  readonly #usageSafetyReadMs: number;
  readonly #resetReadDelayMs: number;
  #usageSafetyTimer: NodeJS.Timeout | null = null;
  #resetReadTimer: NodeJS.Timeout | null = null;
  #settleTimer: NodeJS.Timeout | null = null;
  #lastError: string | null = null;
  #lastErrorScope: string | null = null;
  #lastThreadId: string | null = null;

  constructor(
    service: CodexService,
    client = new AppServerClient(),
    rateCache: RateLimitCacheStore = new RateLimitCache(),
    options: { idleSuspendMs?: number; usageSafetyReadMs?: number; resetReadDelayMs?: number } = {},
  ) {
    super();
    this.#service = service;
    this.#client = client;
    this.#rateCache = rateCache;
    this.#idleSuspendMs = options.idleSuspendMs ?? 30_000;
    this.#usageSafetyReadMs = options.usageSafetyReadMs ?? USAGE_SAFETY_READ_MS;
    this.#resetReadDelayMs = options.resetReadDelayMs ?? RESET_READ_DELAY_MS;
    this.#service.on("snapshot", () => void this.#flush());
    this.#service.on("auth-changed", () => {
      // A live child keeps the old credentials and is replaced; a suspended
      // backend starts fresh with the new ones on the read below.
      const wasActive = this.#backendActive;
      this.#client.recycle(wasActive);
      if (wasActive) this.#holdBackendForUsage();
      else this.refreshUsage("auth-change");
    });
    this.#service.on("usage-hint", () => this.refreshUsage("rollout"));
    this.#client.on("turn-status", (status: AppServerTurnStatus) => {
      if (status.state === "running") {
        this.#runningThreads.add(status.threadId);
        this.#cancelIdleSuspend();
      } else {
        this.#runningThreads.delete(status.threadId);
        this.#scheduleIdleSuspend();
      }
      this.#lastError = null;
      this.emit("status", statusFromTurn(status));
    });
    this.#client.on("rate-limits", (read: UsageRead) => {
      this.#lastError = null;
      this.#service.setUsageRead(read);
      this.#scheduleResetRead(read);
    });
    // A failed usage read belongs on the gauge, not on whichever thread happened
    // to receive the last instruction.
    this.#client.on("rate-limit-error", (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      this.#service.setUsageError(`Codex 사용량을 확인하지 못했습니다: ${detail}`);
    });
    this.#client.on("transport-error", (error: unknown) => {
      this.#reportClientError("Codex App Server 연결이 끊겼습니다", error, true);
      // The last read is no longer live; it stays visible, dimmed, until a new read.
      const detail = error instanceof Error ? error.message : String(error);
      this.#service.setUsageError?.(`Codex App Server 연결이 끊겼습니다: ${detail}`);
    });
  }

  async models(force = false): Promise<ModelOption[]> {
    if (!force && this.#models.length && Date.now() - this.#modelsAt < MODEL_CACHE_MS) {
      return this.#models;
    }
    this.#activateBackend();
    try {
      const models = await this.#client.listModels();
      if (!models.length) throw new Error("사용 가능한 Codex 모델을 찾지 못했습니다.");
      this.#models = models;
      this.#modelsAt = Date.now();
      return models;
    } finally {
      this.#scheduleIdleSuspend();
    }
  }

  async submit(input: InstructionRequest): Promise<InstructionResult> {
    const text = input.text.trim();
    if (!text) return { accepted: false, state: "error", message: "지시 내용을 입력하세요." };
    if (text.length > MAX_INSTRUCTION_LENGTH) {
      return {
        accepted: false,
        state: "error",
        message: `간단 지시는 ${MAX_INSTRUCTION_LENGTH}자까지 입력할 수 있습니다.`,
      };
    }

    const target = this.#service.controlTarget(input.sessionId);
    if (!target) {
      return {
        accepted: false,
        state: "error",
        message: "이 세션은 로컬 미리보기 전용이라 지시를 보낼 수 없습니다.",
      };
    }
    this.#lastThreadId = target.threadId;
    if (this.#queued.has(target.threadId) || this.#dispatching.has(target.threadId)) {
      return {
        accepted: false,
        state: "error",
        message: "이 작업에는 이미 예약되거나 전송 중인 지시가 있습니다.",
      };
    }

    const models = await this.models();
    const model = models.find((entry) => entry.id === input.model);
    if (!model) return { accepted: false, state: "error", message: "선택한 모델을 사용할 수 없습니다." };
    if (!model.supportedReasoningEfforts.some((effort) => effort.id === input.effort)) {
      return { accepted: false, state: "error", message: "선택한 EFFORT를 이 모델에서 사용할 수 없습니다." };
    }
    const request = { ...input, text };

    if (shouldQueueInstruction(target)) {
      this.#queued.set(target.threadId, { request, targetThreadId: target.threadId });
      const status: InstructionStatus = {
        threadId: target.threadId,
        state: "queued",
        message: "현재 작업이 끝나면 이 모델과 EFFORT로 다음 턴을 시작합니다.",
        model: request.model,
        effort: request.effort,
        updatedAt: Date.now(),
      };
      this.emit("status", status);
      return { accepted: true, state: "queued", message: status.message };
    }

    void this.#dispatch(target, request);
    return { accepted: true, state: "starting", message: "Codex에 지시를 전달하는 중입니다." };
  }

  /**
   * The gauge's own lifetime: one read now, then the slow floor. Kept out of the
   * constructor so building the controller still spawns nothing.
   */
  startUsageTelemetry(): void {
    if (this.#usageSafetyTimer) return;
    this.refreshUsage("initial");
    this.#usageSafetyTimer = setInterval(() => this.refreshUsage("poll"), this.#usageSafetyReadMs);
    this.#usageSafetyTimer.unref?.();
  }

  /**
   * A usage read owns the backend only for as long as the read takes. A cold
   * backend reads on start; a warm one takes the request as-is so signal reads
   * stay spaced.
   */
  refreshUsage(reason: UsageRefreshReason): void {
    if (this.#backendActive) this.#client.requestUsageRefresh(reason);
    else this.#activateBackend();
    this.#holdBackendForUsage();
  }

  dispose(): void {
    this.#cancelIdleSuspend();
    if (this.#usageSafetyTimer) clearInterval(this.#usageSafetyTimer);
    this.#usageSafetyTimer = null;
    if (this.#resetReadTimer) clearTimeout(this.#resetReadTimer);
    this.#resetReadTimer = null;
    if (this.#settleTimer) clearTimeout(this.#settleTimer);
    this.#settleTimer = null;
    this.#queued.clear();
    this.#runningThreads.clear();
    this.#client.dispose();
  }

  /** A real control need, never Notch construction, owns the backend lifetime. */
  #activateBackend(): void {
    this.#cancelIdleSuspend();
    if (this.#backendActive) return;
    this.#backendActive = true;
    this.#client.startRateLimitTelemetry(RATE_LIMIT_POLL_MS);
  }

  /** Restarts the idle countdown, so a run of hints keeps one child instead of respawning. */
  #holdBackendForUsage(): void {
    this.#cancelIdleSuspend();
    this.#scheduleIdleSuspend();
  }

  /** A window that has reset drops off the gauge; read again right after it does. */
  #scheduleResetRead(read: UsageRead): void {
    const now = Date.now();
    const nextReset = read.rateLimits
      .map((rate) => rate.resetsAt)
      .filter((resetsAt): resetsAt is number => resetsAt !== null && resetsAt > now)
      .reduce<number | null>((soonest, resetsAt) => (soonest === null || resetsAt < soonest ? resetsAt : soonest), null);
    if (this.#resetReadTimer) clearTimeout(this.#resetReadTimer);
    this.#resetReadTimer = null;
    if (nextReset === null) return;
    const delay = Math.min(nextReset - now + this.#resetReadDelayMs, MAX_TIMER_MS);
    this.#resetReadTimer = setTimeout(() => {
      this.#resetReadTimer = null;
      this.refreshUsage("poll");
    }, delay);
    this.#resetReadTimer.unref?.();
  }

  #cancelIdleSuspend(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
  }

  #scheduleIdleSuspend(): void {
    if (!this.#backendActive || this.#idleTimer) return;
    if (this.#queued.size || this.#dispatching.size || this.#runningThreads.size) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#queued.size || this.#dispatching.size || this.#runningThreads.size) return;
      if (this.#client.suspend()) {
        this.#backendActive = false;
        return;
      }
      // A usage/RPC request raced this timer; let it settle and retry rather than
      // interrupting an accepted request.
      this.#scheduleIdleSuspend();
    }, this.#idleSuspendMs);
    this.#idleTimer.unref?.();
  }

  /**
   * `affectsTurns` separates the two failure kinds. A rate-limit read failing
   * says nothing about a turn that is still running, so marking those threads
   * as errored would report a healthy instruction as failed. Transport loss does
   * kill the turns, and it also has to surface when no instruction was ever sent
   * — that is the most common way the App Server fails.
   */
  #reportClientError(scope: string, error: unknown, affectsTurns: boolean): void {
    const detail = error instanceof Error ? error.message : String(error);
    const message = `${scope}: ${detail}`;
    if (scope === this.#lastErrorScope && message === this.#lastError) return;
    this.#lastError = message;
    this.#lastErrorScope = scope;

    const threadIds = affectsTurns && this.#runningThreads.size
      ? [...this.#runningThreads]
      : [this.#lastThreadId];
    if (affectsTurns) this.#runningThreads.clear();
    for (const threadId of threadIds) {
      this.emit("status", {
        threadId,
        state: "error",
        message,
        model: null,
        effort: null,
        updatedAt: Date.now(),
      } satisfies InstructionStatus);
    }
  }

  async #flush(): Promise<void> {
    for (const [threadId, queued] of this.#queued) {
      const target = this.#service.controlTarget(queued.request.sessionId);
      if (!target || target.threadId !== queued.targetThreadId) {
        this.#queued.delete(threadId);
        this.emit("status", {
          threadId,
          state: "error",
          message: "예약한 Codex 작업을 더 이상 찾을 수 없습니다.",
          model: queued.request.model,
          effort: queued.request.effort,
          updatedAt: Date.now(),
        } satisfies InstructionStatus);
        continue;
      }
      if (shouldQueueInstruction(target)) continue;
      this.#queued.delete(threadId);
      void this.#dispatch(target, queued.request);
    }
    // Snapshots only come on content changes now, so a session that went idle
    // and is still settling sends no further one; look again ourselves.
    if (this.#queued.size && !this.#settleTimer) {
      this.#settleTimer = setTimeout(() => {
        this.#settleTimer = null;
        void this.#flush();
      }, SETTLE_MS);
      this.#settleTimer.unref?.();
    }
    this.#scheduleIdleSuspend();
  }

  async #dispatch(target: CodexControlTarget, request: InstructionRequest): Promise<void> {
    if (this.#dispatching.has(target.threadId)) return;
    this.#activateBackend();
    this.#dispatching.add(target.threadId);
    this.emit("status", {
      threadId: target.threadId,
      state: "starting",
      message: "Codex에 지시를 전달하는 중입니다.",
      model: request.model,
      effort: request.effort,
      updatedAt: Date.now(),
    } satisfies InstructionStatus);
    try {
      await this.#client.startInstruction({
        threadId: target.threadId,
        rolloutPath: target.rolloutPath,
        text: request.text,
        model: request.model,
        effort: request.effort,
      });
    } catch (error) {
      this.emit("status", {
        threadId: target.threadId,
        state: "error",
        message: error instanceof Error ? error.message : "Codex 지시 전송에 실패했습니다.",
        model: request.model,
        effort: request.effort,
        updatedAt: Date.now(),
      } satisfies InstructionStatus);
    } finally {
      this.#dispatching.delete(target.threadId);
      this.#scheduleIdleSuspend();
    }
  }
}
