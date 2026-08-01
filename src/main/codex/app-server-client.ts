import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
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
  const primary = rateWindow(limitId, limitName, "primary", "session", bucket.primary);
  const secondary = rateWindow(limitId, limitName, "secondary", "weekly", bucket.secondary);
  return [primary, secondary].filter((entry): entry is RateLimitView => entry !== null);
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

const RATE_LIMIT_POLL_INTERVAL_MS = 5 * 60_000;
const START_BACKOFF_STEPS_MS = [60_000, 120_000, 240_000, 480_000, 900_000] as const;
const MAX_START_BACKOFF_MS = 900_000;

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
  #rateRefreshPending = false;
  #disposed = false;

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
    const refresh = async (): Promise<void> => {
      if (this.#rateRefreshPending || this.#disposed) return;
      this.#rateRefreshPending = true;
      try {
        await this.#ensureStarted();
        const response = await this.#request("account/rateLimits/read", {}, 30_000);
        this.emit("rate-limits", parseAppServerRateLimits(response));
      } catch (error) {
        this.emit("rate-limit-error", error instanceof Error ? error : new Error(String(error)));
      } finally {
        this.#rateRefreshPending = false;
      }
    };
    if (!options.skipInitialPoll) void refresh();
    this.#rateTimer = setInterval(() => void refresh(), intervalMs);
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
      this.#startFailures += 1;
      this.#startBlockedUntil = Date.now() + startBackoffMs(this.#startFailures);
      throw error;
    } finally {
      this.#starting = null;
    }
  }

  async #start(): Promise<void> {
    if (this.#disposed) throw new Error("Codex 제어기가 종료되었습니다.");
    const executable = await resolveCodexExecutable();
    const child = spawn(executable, ["app-server"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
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
      this.#stop(failure);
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
    if (message.method === "account/rateLimits/updated") {
      const rateLimits = parseAppServerRateLimits(message.params);
      if (rateLimits.length) this.emit("rate-limits", rateLimits);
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
        reject(new Error(`${method} 응답 시간이 초과되었습니다.`));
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

  #stop(error: Error): void {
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
    if (!this.#disposed) this.emit("transport-error", error);
  }
}
