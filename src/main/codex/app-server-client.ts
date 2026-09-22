import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { access, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline, { type Interface as ReadlineInterface } from "node:readline";
import type { ModelOption, RateLimitView } from "../../shared/contracts";

interface JsonRpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface ActiveTurn {
  threadId: string;
  model: string;
  effort: string;
}

export interface StartInstructionOptions {
  threadId: string;
  rolloutPath: string;
  text: string;
  model: string;
  effort: string;
}

export interface AppServerTurnStatus {
  threadId: string;
  state: "running" | "completed" | "blocked" | "error";
  message: string;
  model: string;
  effort: string;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeEpoch(value: unknown): number | null {
  const epoch = asNumber(value);
  if (epoch === null) return null;
  return epoch < 1_000_000_000_000 ? epoch * 1_000 : epoch;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function versionedExecutables(root: string): Promise<Array<{ path: string; modifiedAt: number }>> {
  let entries = [];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const found: Array<{ path: string; modifiedAt: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(root, entry.name, process.platform === "win32" ? "codex.exe" : "codex");
    if (!(await isFile(candidate))) continue;
    const info = await stat(candidate);
    found.push({ path: candidate, modifiedAt: info.mtimeMs });
  }
  return found;
}

export async function resolveCodexExecutable(): Promise<string> {
  const candidates: Array<{ path: string; modifiedAt: number }> = [];
  const configured = process.env.CODEX_EXECUTABLE;
  if (configured && (await isFile(configured))) {
    candidates.push({ path: configured, modifiedAt: Number.MAX_SAFE_INTEGER });
  }

  const packaged = path.join(process.resourcesPath, process.platform === "win32" ? "codex.exe" : "codex");
  if (await isFile(packaged)) candidates.push({ path: packaged, modifiedAt: Number.MAX_SAFE_INTEGER - 1 });

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    candidates.push(...(await versionedExecutables(path.join(localAppData, "OpenAI", "Codex", "bin"))));
  }

  candidates.sort((left, right) => right.modifiedAt - left.modifiedAt);
  return candidates[0]?.path ?? "codex";
}

function modelOptions(value: unknown): ModelOption[] {
  const result = asObject(value);
  const data = Array.isArray(result?.data) ? result.data : [];
  return data.flatMap((entry) => {
    const model = asObject(entry);
    const id = asString(model?.id) ?? asString(model?.model);
    if (!id) return [];
    const efforts = Array.isArray(model?.supportedReasoningEfforts)
      ? model.supportedReasoningEfforts.flatMap((candidate) => {
          const effort = asObject(candidate);
          const effortId = asString(effort?.reasoningEffort);
          return effortId
            ? [{ id: effortId, description: asString(effort?.description) }]
            : [];
        })
      : [];
    const defaultEffort = asString(model?.defaultReasoningEffort) ?? efforts[0]?.id ?? "medium";
    return [{
      id,
      displayName: asString(model?.displayName) ?? id,
      isDefault: model?.isDefault === true,
      defaultReasoningEffort: defaultEffort,
      supportedReasoningEfforts: efforts,
    }];
  });
}

function rateWindow(
  limitId: string,
  limitName: string,
  slot: "primary" | "secondary",
  fallbackPeriod: "session" | "weekly",
  value: unknown,
): RateLimitView | null {
  const window = asObject(value);
  const usedPercent = asNumber(window?.usedPercent) ?? asNumber(window?.used_percent);
  if (usedPercent === null) return null;
  const windowMinutes =
    asNumber(window?.windowDurationMins) ?? asNumber(window?.window_minutes);
  const period =
    windowMinutes !== null && windowMinutes >= 7 * 24 * 60
      ? "weekly"
      : windowMinutes !== null && windowMinutes <= 24 * 60
        ? "session"
        : fallbackPeriod;
  return {
    id: `${limitId}:${slot}`,
    label: `${limitName} · ${period}`,
    usedPercent,
    remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
    resetsAt: normalizeEpoch(window?.resetsAt ?? window?.resets_at),
    windowMinutes,
  };
}

function parseRateBucket(value: unknown, fallbackId = "codex"): RateLimitView[] {
  const bucket = asObject(value);
  if (!bucket) return [];
  const limitId = asString(bucket.limitId) ?? asString(bucket.limit_id) ?? fallbackId;
  const limitName = asString(bucket.limitName) ?? asString(bucket.limit_name) ?? "Codex";
  const reached = asString(bucket.rateLimitReachedType) ?? asString(bucket.rate_limit_reached_type);
  const primary = rateWindow(limitId, limitName, "primary", "session", bucket.primary);
  const secondary = rateWindow(limitId, limitName, "secondary", "weekly", bucket.secondary);
  return [primary, secondary]
    .filter((entry): entry is RateLimitView => entry !== null)
    .map((entry) => (reached ? { ...entry, reached: true } : entry));
}

export function parseAppServerRateLimits(value: unknown): RateLimitView[] {
  const result = asObject(value);
  if (!result) return [];
  const byLimitId = asObject(result.rateLimitsByLimitId ?? result.rate_limits_by_limit_id);
  if (byLimitId && Object.keys(byLimitId).length > 0) {
    return Object.entries(byLimitId).flatMap(([limitId, bucket]) =>
      parseRateBucket(bucket, limitId),
    );
  }
  return parseRateBucket(result.rateLimits ?? result.rate_limits);
}

/** One full `account/rateLimits/read`: every bucket of one account, observed at one instant. */
export interface UsageRead {
  /** SHA-256 of the backend account id; null when the backend did not say whose usage this is. */
  accountKey: string | null;
  rateLimits: RateLimitView[];
  observedAt: number;
}

export function parseAppServerRateLimitRead(value: unknown, observedAt = Date.now()): UsageRead {
  const accountId = asString(asObject(value)?.accountId);
  return {
    accountKey: accountId ? createHash("sha256").update(accountId).digest("hex") : null,
    rateLimits: parseAppServerRateLimits(value),
    observedAt,
  };
}

export type UsageRefreshReason = "initial" | "poll" | "notification" | "rollout" | "auth-change";

const RATE_LIMIT_POLL_INTERVAL_MS = 5 * 60_000;
// Notifications and rollout records arrive once per model call while any turn
// runs, and each read is a backend round trip, so signal-driven reads are spaced.
export const SIGNAL_REFRESH_MIN_GAP_MS = 10_000;
const START_BACKOFF_STEPS_MS = [5_000, 15_000, 30_000, 60_000, 120_000] as const;
const MAX_START_BACKOFF_MS = 120_000;

class RecycledError extends Error {}
class RequestTimeoutError extends Error {}

export type SpawnAppServer = (executable: string) => ChildProcessWithoutNullStreams;

const spawnAppServer: SpawnAppServer = (executable) =>
  spawn(executable, ["app-server"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });

// Reads asked for by a real need outrank reads asked for by a signal, and are
// not held back by the signal gap.
function strongerReason(left: UsageRefreshReason | null, right: UsageRefreshReason): UsageRefreshReason {
  const signal = (reason: UsageRefreshReason | null) => reason === "notification" || reason === "rollout";
  return left && !signal(left) ? left : signal(right) && left ? left : right;
}

function startBackoffMs(consecutiveFailures: number): number {
  const step = Math.min(Math.max(consecutiveFailures, 1), START_BACKOFF_STEPS_MS.length) - 1;
  return START_BACKOFF_STEPS_MS[step] ?? MAX_START_BACKOFF_MS;
}

// Spawned App Servers must never outlive this process, so every live child is
// tracked here and killed from a single process-level exit hook.
const liveChildren = new Set<ChildProcessWithoutNullStreams>();
let exitHookInstalled = false;

function killChild(child: ChildProcessWithoutNullStreams): void {
  liveChildren.delete(child);
  if (child.killed) return;
  try {
    child.kill();
  } catch {
    // The App Server may already be gone; cleanup is best-effort.
  }
}

function trackChild(child: ChildProcessWithoutNullStreams): void {
  liveChildren.add(child);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const live of [...liveChildren]) killChild(live);
  });
}

export class AppServerClient extends EventEmitter {
  #child: ChildProcessWithoutNullStreams | null = null;
  #lines: ReadlineInterface | null = null;
  #pending = new Map<number, PendingRequest>();
  #activeTurns = new Map<string, ActiveTurn>();
  #requestId = 0;
  #starting: Promise<void> | null = null;
  #startFailures = 0;
  #startBlockedUntil = 0;
  #rateTimer: NodeJS.Timeout | null = null;
  #refreshInFlight: Promise<void> | null = null;
  #refreshQueued: UsageRefreshReason | null = null;
  #signalTimer: NodeJS.Timeout | null = null;
  #lastRefreshStartedAt = 0;
  #recyclePending = false;
  // Bumped whenever the credentials may have changed; a read begun under an
  // older generation belongs to the previous login and is never published.
  #generation = 0;
  #disposed = false;
  readonly #spawn: SpawnAppServer;
  readonly #resolveExecutable: () => Promise<string>;

  constructor(
    spawnChild: SpawnAppServer = spawnAppServer,
    resolveExecutable: () => Promise<string> = resolveCodexExecutable,
  ) {
    super();
    this.#spawn = spawnChild;
    this.#resolveExecutable = resolveExecutable;
  }

  async listModels(): Promise<ModelOption[]> {
    await this.#ensureStarted();
    const response = await this.#request("model/list", {
      cursor: null,
      limit: 100,
      includeHidden: false,
    });
    return modelOptions(response);
  }

  startRateLimitTelemetry(
    intervalMs = RATE_LIMIT_POLL_INTERVAL_MS,
    options: { skipInitialPoll?: boolean } = {},
  ): void {
    if (this.#rateTimer || this.#disposed) return;
    if (!options.skipInitialPoll) this.requestUsageRefresh("initial");
    this.#rateTimer = setInterval(() => this.requestUsageRefresh("poll"), intervalMs);
  }

  /**
   * Retires an idle App Server without permanently disposing this client.
   * `dispose()` remains reserved for final Notch shutdown.
   */
  suspend(): boolean {
    if (this.#disposed) return true;
    if (this.#activeTurns.size || this.#pending.size || this.#refreshInFlight) return false;
    this.#generation += 1;
    if (this.#rateTimer) clearInterval(this.#rateTimer);
    this.#rateTimer = null;
    if (this.#signalTimer) clearTimeout(this.#signalTimer);
    this.#signalTimer = null;
    this.#refreshQueued = null;
    this.#recyclePending = false;
    if (this.#child) this.#stop(new RecycledError("Codex App Server를 유휴 종료합니다."), true);
    return true;
  }

  /**
   * The full read is the only source of numbers; everything else only asks for
   * one. At most one read is in flight, and any number of requests made while it
   * runs collapse into a single follow-up read.
   */
  requestUsageRefresh(reason: UsageRefreshReason): void {
    if (this.#disposed) return;
    // Until the restart happens the old child still answers for the old login.
    if (this.#recyclePending) {
      this.#refreshQueued = strongerReason(this.#refreshQueued, "auth-change");
      return;
    }
    if (reason === "notification" || reason === "rollout") {
      const waitMs = this.#lastRefreshStartedAt + SIGNAL_REFRESH_MIN_GAP_MS - Date.now();
      if (this.#lastRefreshStartedAt > 0 && waitMs > 0) {
        this.#signalTimer ??= setTimeout(() => {
          this.#signalTimer = null;
          this.requestUsageRefresh("poll");
        }, waitMs);
        return;
      }
    }
    if (this.#refreshInFlight) {
      this.#refreshQueued = strongerReason(this.#refreshQueued, reason);
      return;
    }
    if (reason !== "notification" && reason !== "rollout" && this.#signalTimer) {
      clearTimeout(this.#signalTimer);
      this.#signalTimer = null;
    }
    this.#refreshInFlight = this.#readUsage().finally(() => {
      this.#refreshInFlight = null;
      const queued = this.#refreshQueued;
      if (!queued) return;
      this.#refreshQueued = null;
      this.requestUsageRefresh(queued);
    });
  }

  /**
   * A running App Server keeps the credentials it started with, so a changed
   * login only takes effect in a new child. A turn this notch started is not cut
   * off for it: the restart waits until that turn finishes.
   */
  recycle(refreshUsage = true): void {
    if (this.#disposed) return;
    this.#generation += 1;
    if (this.#signalTimer) clearTimeout(this.#signalTimer);
    this.#signalTimer = null;
    if (this.#activeTurns.size) {
      this.#recyclePending = true;
      return;
    }
    this.#recyclePending = false;
    this.#refreshQueued = null;
    this.#startFailures = 0;
    this.#startBlockedUntil = 0;
    if (this.#child) this.#stop(new RecycledError("App Server를 다시 시작합니다."), true);
    if (refreshUsage) this.requestUsageRefresh("auth-change");
  }

  async #readUsage(retry = true): Promise<void> {
    this.#lastRefreshStartedAt = Date.now();
    const generation = this.#generation;
    try {
      await this.#ensureStarted();
      const response = await this.#request("account/rateLimits/read", {}, 30_000);
      if (generation !== this.#generation || this.#recyclePending) {
        this.#refreshQueued = strongerReason(this.#refreshQueued, "auth-change");
        return;
      }
      this.emit("rate-limits", parseAppServerRateLimitRead(response));
    } catch (error) {
      if (error instanceof RecycledError) {
        // The child was replaced under this read; the new one is read next.
        this.#refreshQueued = strongerReason(this.#refreshQueued, "auth-change");
        return;
      }
      // A child that is up but no longer answers never trips the start backoff,
      // so it would stay wedged until the next poll. Replace it once. An error
      // the server did answer with (logged out, offline) is not a wedge.
      if (retry && error instanceof RequestTimeoutError && this.#child && !this.#activeTurns.size) {
        this.#stop(new RecycledError("App Server가 응답하지 않아 다시 시작합니다."), true);
        return this.#readUsage(false);
      }
      this.emit("rate-limit-error", error instanceof Error ? error : new Error(String(error)));
    }
  }

  async startInstruction(options: StartInstructionOptions): Promise<void> {
    await this.#ensureStarted();
    const resumed = asObject(await this.#request("thread/resume", {
      threadId: options.threadId,
      path: options.rolloutPath,
      model: options.model,
    }, 30_000));
    const resumedThread = asObject(resumed?.thread);
    const threadId = asString(resumedThread?.id) ?? options.threadId;
    const started = asObject(await this.#request("turn/start", {
      threadId,
      input: [{ type: "text", text: options.text }],
      model: options.model,
      effort: options.effort,
    }, 30_000));
    const turn = asObject(started?.turn);
    const turnId = asString(turn?.id);
    if (!turnId) throw new Error("Codex가 새 턴 ID를 반환하지 않았습니다.");
    this.#activeTurns.set(turnId, {
      threadId,
      model: options.model,
      effort: options.effort,
    });
    this.emit("turn-status", {
      threadId,
      state: "running",
      message: "지시를 Codex에 전달했습니다.",
      model: options.model,
      effort: options.effort,
    } satisfies AppServerTurnStatus);
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#rateTimer) clearInterval(this.#rateTimer);
    this.#rateTimer = null;
    if (this.#signalTimer) clearTimeout(this.#signalTimer);
    this.#signalTimer = null;
    this.#stop(new Error("Codex Notch가 종료되었습니다."));
  }

  async #ensureStarted(): Promise<void> {
    if (this.#child && !this.#child.killed) return;
    if (this.#starting) return this.#starting;
    const waitMs = this.#startBlockedUntil - Date.now();
    if (waitMs > 0) {
      throw new Error(
        `Codex App Server 연결에 반복 실패해 ${Math.ceil(waitMs / 1_000)}초 뒤에 다시 시도합니다.`,
      );
    }
    this.#starting = this.#start();
    try {
      await this.#starting;
      this.#startFailures = 0;
      this.#startBlockedUntil = 0;
    } catch (error) {
      if (!(error instanceof RecycledError)) {
        this.#startFailures += 1;
        this.#startBlockedUntil = Date.now() + startBackoffMs(this.#startFailures);
      }
      throw error;
    } finally {
      this.#starting = null;
    }
  }

  async #start(): Promise<void> {
    if (this.#disposed) throw new Error("Codex 제어기가 종료되었습니다.");
    const executable = await this.#resolveExecutable();
    const child = this.#spawn(executable);
    trackChild(child);
    this.#child = child;
    this.#lines = readline.createInterface({ input: child.stdout });
    this.#lines.on("line", (line) => this.#onLine(line));
    child.once("error", (error) => this.#stop(error));
    child.once("close", (code) => {
      liveChildren.delete(child);
      if (this.#child !== child) return;
      this.#stop(new Error(`Codex App Server가 종료되었습니다. (${code ?? "unknown"})`));
    });
    child.stderr.on("data", () => {
      // App Server emits non-fatal diagnostics on stderr; JSON-RPC remains authoritative.
    });

    try {
      await this.#request("initialize", {
        clientInfo: { name: "codex_notch", title: "Codex Notch", version: "0.1.0" },
        capabilities: { experimentalApi: false },
      }, 30_000);
      this.#send({ method: "initialized", params: {} });
    } catch (error) {
      // A half-open child would keep #ensureStarted from ever restarting it.
      const failure = error instanceof Error ? error : new Error(String(error));
      // A recycle already stopped this child quietly; stopping again would
      // report a transport loss that did not happen.
      if (!(failure instanceof RecycledError)) this.#stop(failure);
      throw failure;
    }
  }

  #onLine(line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }

    if (message.method && message.id !== undefined) {
      this.#declineServerRequest(message);
      return;
    }

    if (typeof message.id === "number") {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message ?? "Codex App Server 요청 실패"));
      else pending.resolve(message.result);
      return;
    }

    if (message.method === "turn/completed") this.#handleTurnCompleted(message.params);
    // The update is sparse (one bucket, no account id), so applying it would
    // erase the other buckets. It only says a full read is worth doing.
    if (message.method === "account/rateLimits/updated" || message.method === "account/updated") {
      this.requestUsageRefresh("notification");
    }
  }

  #handleTurnCompleted(paramsValue: unknown): void {
    const params = asObject(paramsValue);
    const turn = asObject(params?.turn);
    const turnId = asString(turn?.id);
    if (!turnId) return;
    const active = this.#activeTurns.get(turnId);
    if (!active) return;
    this.#activeTurns.delete(turnId);
    if (this.#recyclePending && !this.#activeTurns.size) queueMicrotask(() => this.recycle());
    const status = asString(turn?.status);
    const error = asObject(turn?.error);
    const completed = status === "completed";
    this.emit("turn-status", {
      ...active,
      state: completed ? "completed" : "error",
      message: completed
        ? "Codex가 지시 처리를 완료했습니다."
        : asString(error?.message) ?? "Codex 지시 처리가 중단되었습니다.",
    } satisfies AppServerTurnStatus);
  }

  #declineServerRequest(message: JsonRpcMessage): void {
    const params = asObject(message.params);
    const threadId = asString(params?.threadId);
    const active = [...this.#activeTurns.values()].find((turn) => turn.threadId === threadId);
    this.#send({
      id: message.id,
      error: {
        code: -32001,
        message: "Codex Notch는 권한 요청을 자동 승인하지 않습니다. Codex 앱에서 다시 실행해 주세요.",
      },
    });
    if (!active) return;
    this.emit("turn-status", {
      ...active,
      state: "blocked",
      message: "권한 또는 추가 응답이 필요해 자동 실행을 멈췄습니다. Codex 앱에서 이어가세요.",
    } satisfies AppServerTurnStatus);
  }

  #request(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    const id = ++this.#requestId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new RequestTimeoutError(`${method} 응답 시간이 초과되었습니다.`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  #send(message: JsonRpcMessage): void {
    if (!this.#child || this.#child.killed || !this.#child.stdin.writable) {
      throw new Error("Codex App Server에 연결되지 않았습니다.");
    }
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #stop(error: Error, quiet = false): void {
    const child = this.#child;
    if (child) killChild(child);
    this.#child = null;
    this.#lines?.close();
    this.#lines = null;
    for (const request of this.#pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.#pending.clear();
    this.#activeTurns.clear();
    if (!this.#disposed && !quiet) this.emit("transport-error", error);
  }
}
