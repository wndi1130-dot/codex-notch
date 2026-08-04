import path from "node:path";
import type {
  ArtifactView,
  SessionProgress,
  SubagentUse,
} from "../../shared/contracts";
import { EMPTY_DIFF } from "../../shared/contracts";
import { detectStall } from "../agent-insight";

/**
 * Claude does not publish the model's real context size in the transcript, so the
 * occupancy ratio is reported against a fixed window and clamped.
 */
export const CLAUDE_CONTEXT_WINDOW_TOKENS = 1_000_000;
export const COMPLETE_HOLD_MS = 8_000;

const MAX_SESSION_ARTIFACTS = 20;
const MAX_SUBAGENTS = 24;
const MAX_TRACKED_DISPATCHES = 200;
const MAX_TRACKED_MESSAGES = 4_000;
const DETAIL_LIMIT = 180;

const TOOL_LABELS: Record<string, string> = {
  Agent: "서브에이전트 실행 중",
  Artifact: "아티팩트 게시 중",
  Bash: "명령 실행 중",
  BashOutput: "명령 출력 확인 중",
  Edit: "파일 수정 중",
  ExitPlanMode: "계획 확정 중",
  Glob: "파일 찾는 중",
  Grep: "코드 검색 중",
  KillShell: "명령 정리 중",
  Monitor: "상태 감시 중",
  NotebookEdit: "노트북 수정 중",
  Read: "파일 읽는 중",
  SendMessage: "에이전트에 전달 중",
  Skill: "스킬 실행 중",
  SlashCommand: "명령 실행 중",
  Task: "서브에이전트 실행 중",
  TodoWrite: "할 일 정리 중",
  ToolSearch: "도구 찾는 중",
  WebFetch: "웹 문서 읽는 중",
  WebSearch: "웹 검색 중",
  Write: "파일 쓰는 중",
};

const WRITE_TOOLS: Record<string, ArtifactView["source"]> = {
  Write: "created",
  Edit: "changed",
  NotebookEdit: "changed",
};

interface AgentDispatch {
  label: string;
  agentType: string;
  model: string | null;
  at: number;
}

export interface ClaudeParseState {
  sessionId: string;
  cwd: string | null;
  modifiedAt: number;
  session: SessionProgress;
  title: string | null;
  startedAt: number | null;
  /** output_tokens keyed by message id — one assistant turn is split across several records. */
  outputByMessage: Map<string, number>;
  retiredOutputTokens: number;
  lastInputTokens: number | null;
  contextTokens: number | null;
  sawAssistant: boolean;
  latestToolTarget: string | null;
  latestToolLabel: string | null;
  artifactCandidates: Map<string, ArtifactView>;
  subagents: Map<string, SubagentUse>;
  countedSubagentLines: Set<string>;
  subagentLines: { added: number; removed: number };
  editLines: { added: number; removed: number };
  dispatches: Map<string, AgentDispatch>;
  /** The newest record seen, and whether it left a tool call unanswered. */
  lastRecord: { at: number; awaitingTool: boolean } | null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function recordTime(record: Record<string, unknown>, fallback: number): number {
  const timestamp = asString(record.timestamp);
  if (!timestamp) return fallback;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Keeps the author's own wording. Assembling a sentence from English fragments
 * produced information-free text in the Codex store, so this only trims.
 */
/** Pulls the concrete object of a tool call — a path, a command, a pattern. */
function toolTargetFrom(input: Record<string, unknown> | null): string | null {
  if (!input) return null;
  for (const key of ["file_path", "path", "command", "pattern", "query", "url", "notebook_path"]) {
    const value = input[key];
    const text = Array.isArray(value) ? asString(value[0]) : asString(value);
    if (text) return firstSentence(text, 72);
  }
  return null;
}

export function firstSentence(value: unknown, limit = DETAIL_LIMIT): string {
  const raw = asString(value)?.trim();
  if (!raw) return "";
  const firstLine = raw.split(/\r?\n/u).find((line) => line.trim().length > 0)?.trim() ?? "";
  if (!firstLine) return "";
  // A period earlier than this is usually a version or a file name, not a sentence end.
  const stop = firstLine.search(/[.!?。](?:\s|$)/u);
  const sentence = stop >= 8 ? firstLine.slice(0, stop + 1) : firstLine;
  const compact = sentence.replace(/\s+/gu, " ").trim();
  return compact.length > limit ? `${compact.slice(0, limit - 1)}…` : compact;
}

export function toolLabel(name: string): string {
  const known = TOOL_LABELS[name];
  if (known) return known;
  const parts = name.split("__");
  const server = parts[1];
  if (parts[0] === "mcp" && parts.length >= 3 && server) return `${server} 도구 실행 중`;
  return name || "작업 중";
}

function artifactKey(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

function resolveArtifactPath(candidate: string, cwd: string | null): string | null {
  const value = candidate.trim();
  if (!value || /^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) return null;
  if (path.isAbsolute(value)) return path.normalize(value);
  if (!cwd) return null;
  return path.normalize(path.resolve(cwd, value));
}

function artifactRelativePath(filePath: string, cwd: string | null): string {
  if (!cwd) return path.basename(filePath);
  const relative = path.relative(cwd, filePath);
  return relative && !relative.startsWith(`..${path.sep}`) && relative !== ".."
    ? relative
    : path.basename(filePath);
}

function emptySession(sessionId: string, modifiedAt: number): SessionProgress {
  return {
    threadId: sessionId,
    title: "Claude session",
    cwdLabel: "Claude",
    mode: "idle",
    phase: "대기",
    detail: "Claude 활동 대기 중",
    model: null,
    effort: null,
    startedAt: null,
    updatedAt: modifiedAt,
    completedAt: null,
    plan: [],
    diff: { ...EMPTY_DIFF },
    artifacts: [],
    attention: null,
    origin: "desktop",
    parentThreadId: null,
    access: "direct",
    openThreadId: null,
    subagents: [],
    timeline: [],
    contextUsed: null,
    tokensUsed: null,
    stalledSince: null,
  };
}

export function createClaudeParseState(
  sessionId: string,
  cwd: string | null,
  modifiedAt: number,
): ClaudeParseState {
  const session = emptySession(sessionId, modifiedAt);
  if (cwd) {
    session.cwdLabel = path.basename(cwd) || cwd;
    session.title = session.cwdLabel;
  }
  return {
    sessionId,
    cwd: cwd ? path.normalize(cwd) : null,
    modifiedAt,
    session,
    title: null,
    startedAt: null,
    outputByMessage: new Map<string, number>(),
    retiredOutputTokens: 0,
    lastInputTokens: null,
    contextTokens: null,
    sawAssistant: false,
    latestToolTarget: null,
    latestToolLabel: null,
    artifactCandidates: new Map<string, ArtifactView>(),
    subagents: new Map<string, SubagentUse>(),
    countedSubagentLines: new Set<string>(),
    subagentLines: { added: 0, removed: 0 },
    editLines: { added: 0, removed: 0 },
    dispatches: new Map<string, AgentDispatch>(),
    lastRecord: null,
  };
}

function rememberArtifact(
  state: ClaudeParseState,
  candidate: string,
  timestamp: number,
  source: ArtifactView["source"],
): void {
  const filePath = resolveArtifactPath(candidate, state.cwd);
  if (!filePath) return;
  const key = artifactKey(filePath);
  const existing = state.artifactCandidates.get(key);
  state.artifactCandidates.set(key, {
    path: filePath,
    name: path.basename(filePath),
    relativePath: artifactRelativePath(filePath, state.cwd),
    // A file written once and edited later stays "created".
    source: existing?.source === "created" ? "created" : source,
    updatedAt: Math.max(timestamp, existing?.updatedAt ?? 0),
    size: existing?.size ?? null,
    exists: existing?.exists ?? false,
  });
}

function rememberDispatch(state: ClaudeParseState, id: string, dispatch: AgentDispatch): void {
  if (state.dispatches.size >= MAX_TRACKED_DISPATCHES) {
    const oldest = state.dispatches.keys().next();
    if (!oldest.done) state.dispatches.delete(oldest.value);
  }
  state.dispatches.set(id, dispatch);
}

function rememberOutputTokens(state: ClaudeParseState, messageId: string, tokens: number): void {
  if (!state.outputByMessage.has(messageId) && state.outputByMessage.size >= MAX_TRACKED_MESSAGES) {
    const oldest = state.outputByMessage.keys().next();
    if (!oldest.done) {
      state.retiredOutputTokens += state.outputByMessage.get(oldest.value) ?? 0;
      state.outputByMessage.delete(oldest.value);
    }
  }
  state.outputByMessage.set(messageId, tokens);
}

function applyUsage(state: ClaudeParseState, messageId: string, usage: Record<string, unknown>): void {
  const output = asNumber(usage.output_tokens);
  if (output !== null) rememberOutputTokens(state, messageId, output);

  const input = asNumber(usage.input_tokens) ?? 0;
  const cacheRead = asNumber(usage.cache_read_input_tokens) ?? 0;
  const cacheCreation = asNumber(usage.cache_creation_input_tokens) ?? 0;
  state.lastInputTokens = input;
  // cache_read_input_tokens is restated in full on every turn, so it describes the
  // current occupancy — it must never be summed across turns.
  state.contextTokens = input + cacheRead + cacheCreation;
}

function applySubagentResult(
  state: ClaudeParseState,
  result: Record<string, unknown>,
  dispatch: AgentDispatch | undefined,
  isError: boolean,
  timestamp: number,
): void {
  const agentId = asString(result.agentId);
  if (!agentId) return;
  const existing = state.subagents.get(agentId);
  const status = asString(result.status);
  const launched = result.isAsync === true && status === "async_launched";
  const completed = status === "completed";
  const failed =
    isError ||
    result.wasInterrupted === true ||
    status === "failed" ||
    status === "error" ||
    status === "cancelled";

  const durationMs = asNumber(result.totalDurationMs) ?? existing?.durationMs ?? null;
  const nextState: SubagentUse["state"] = failed
    ? "failed"
    : completed
      ? "completed"
      : launched
        ? "running"
        : existing?.state ?? "running";

  state.subagents.set(agentId, {
    id: agentId,
    label:
      firstSentence(result.description, 80) ||
      existing?.label ||
      dispatch?.label ||
      agentId.slice(0, 8),
    agentType:
      asString(result.agentType) ?? existing?.agentType ?? dispatch?.agentType ?? "agent",
    model: asString(result.resolvedModel) ?? existing?.model ?? dispatch?.model ?? null,
    state: nextState,
    startedAt:
      existing?.startedAt ??
      dispatch?.at ??
      (durationMs !== null && !launched ? timestamp - durationMs : timestamp),
    durationMs,
    totalTokens: asNumber(result.totalTokens) ?? existing?.totalTokens ?? null,
    toolUseCount: asNumber(result.totalToolUseCount) ?? existing?.toolUseCount ?? null,
  });

  const toolStats = asObject(result.toolStats);
  if (toolStats && !state.countedSubagentLines.has(agentId)) {
    state.countedSubagentLines.add(agentId);
    state.subagentLines.added += asNumber(toolStats.linesAdded) ?? 0;
    state.subagentLines.removed += asNumber(toolStats.linesRemoved) ?? 0;
  }
}

/** Edit and Write results carry the applied hunks, so the line counts are exact. */
function countStructuredPatch(value: unknown): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const entry of asArray(value)) {
    const hunk = asObject(entry);
    if (!hunk) continue;
    for (const raw of asArray(hunk.lines)) {
      const line = asString(raw);
      if (!line) continue;
      if (line.startsWith("+")) added += 1;
      else if (line.startsWith("-")) removed += 1;
    }
  }
  return { added, removed };
}

function applyAssistant(
  state: ClaudeParseState,
  record: Record<string, unknown>,
  timestamp: number,
): void {
  const session = state.session;
  const message = asObject(record.message);
  if (!message) return;

  state.sawAssistant = true;
  session.model = asString(message.model) ?? session.model;
  session.effort = asString(record.effort) ?? session.effort;

  const messageId = asString(message.id) ?? asString(record.uuid) ?? `${timestamp}`;
  const usage = asObject(message.usage);
  if (usage) applyUsage(state, messageId, usage);

  let sawToolUse = false;
  for (const entry of asArray(message.content)) {
    const block = asObject(entry);
    const blockType = block ? asString(block.type) : null;
    if (!block || !blockType) continue;
    if (blockType === "text") {
      // The assistant's prose is its judgement, not its activity. The notch shows
      // what is being done, so the sentence is read for nothing but discarded.
      continue;
    }
    if (blockType !== "tool_use") continue;
    sawToolUse = true;
    const name = asString(block.name) ?? "tool";
    state.latestToolLabel = toolLabel(name);

    const input = asObject(block.input);
    // A path or a command is an observation; it says what is being touched
    // without repeating what the model thinks about it.
    state.latestToolTarget = toolTargetFrom(input) ?? state.latestToolLabel;
    const callId = asString(block.id);
    if ((name === "Agent" || name === "Task") && callId) {
      rememberDispatch(state, callId, {
        label: firstSentence(input?.description, 80) || "서브에이전트",
        agentType: asString(input?.subagent_type) ?? "general-purpose",
        model: asString(input?.model),
        at: timestamp,
      });
    }
    const writeSource = WRITE_TOOLS[name];
    const filePath = asString(input?.file_path) ?? asString(input?.notebook_path);
    if (writeSource && filePath) rememberArtifact(state, filePath, timestamp, writeSource);
  }

  const stopReason = asString(message.stop_reason);
  // A turn that ends on a tool call is the one shape that can go silent while
  // still looking active; the tool result record is what closes it again.
  if (stopReason === "tool_use" || sawToolUse) {
    state.lastRecord = { at: timestamp, awaitingTool: true };
  }
  if (stopReason === "end_turn" || stopReason === "stop_sequence" || stopReason === "max_tokens") {
    session.mode = "complete";
    session.phase = "완료";
    session.completedAt = timestamp;
  } else {
    session.mode = sawToolUse || stopReason === "tool_use" ? "working" : "thinking";
    session.phase = session.mode === "working" ? state.latestToolLabel ?? "작업 중" : "생각 중";
    session.completedAt = null;
  }
  session.detail = state.latestToolTarget ?? session.phase;
}

function applyUser(
  state: ClaudeParseState,
  record: Record<string, unknown>,
  timestamp: number,
): void {
  const session = state.session;
  const message = asObject(record.message);
  const blocks = message ? asArray(message.content) : [];
  let toolResult = false;
  let isError = false;
  let dispatch: AgentDispatch | undefined;

  for (const entry of blocks) {
    const block = asObject(entry);
    if (!block || asString(block.type) !== "tool_result") continue;
    toolResult = true;
    if (block.is_error === true) isError = true;
    const toolUseId = asString(block.tool_use_id);
    if (toolUseId) {
      dispatch = state.dispatches.get(toolUseId) ?? dispatch;
      state.dispatches.delete(toolUseId);
    }
  }

  const result = asObject(record.toolUseResult);
  if (result) {
    applySubagentResult(state, result, dispatch, isError, timestamp);
    // Each edit result appears once, and appends are never replayed, so the
    // running total does not need its own de-duplication key.
    const patch = countStructuredPatch(result.structuredPatch);
    state.editLines.added += patch.added;
    state.editLines.removed += patch.removed;
  }

  session.completedAt = null;
  session.mode = "thinking";
  session.phase = "생각 중";
  session.detail = toolResult
    ? state.latestToolTarget ?? "도구 결과 확인 중"
    : "새 요청 확인 중";
}

function applySystem(
  state: ClaudeParseState,
  record: Record<string, unknown>,
  timestamp: number,
): void {
  const subtype = asString(record.subtype);
  if (subtype === "api_error") {
    const error = asObject(record.error);
    const status = asNumber(error?.status);
    state.session.mode = "error";
    state.session.phase = "API 오류";
    state.session.detail = status !== null ? `API 오류 ${status}` : "API 오류";
    state.session.completedAt = timestamp;
    return;
  }
  if (subtype === "compact_boundary") {
    // The pre-compact occupancy no longer describes the live context.
    state.contextTokens = null;
  }
}

/** Folds a run of complete JSONL lines into the state, so appends never replay earlier records. */
export function applyClaudeChunk(
  state: ClaudeParseState,
  content: string,
  modifiedAt: number,
): void {
  state.modifiedAt = Math.max(state.modifiedAt, modifiedAt);
  const session = state.session;
  session.updatedAt = Math.max(session.updatedAt, state.modifiedAt);

  for (const line of content.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let record: Record<string, unknown> | null;
    try {
      record = asObject(JSON.parse(line));
    } catch {
      continue;
    }
    if (!record) continue;
    // Subagent turns are written into the same file; they must not drive the
    // main thread's mode, tokens, or detail.
    if (record.isSidechain === true || record.isMeta === true) continue;

    const type = asString(record.type);
    if (!type) continue;
    const timestamp = recordTime(record, state.modifiedAt);
    session.updatedAt = Math.max(session.updatedAt, timestamp);
    state.startedAt = state.startedAt === null ? timestamp : Math.min(state.startedAt, timestamp);
    // Any record breaks the silence; applyAssistant re-opens it for a tool call.
    state.lastRecord = { at: timestamp, awaitingTool: false };

    if (!state.cwd) {
      const cwd = asString(record.cwd);
      if (cwd) {
        state.cwd = path.normalize(cwd);
        session.cwdLabel = path.basename(cwd) || cwd;
        if (!state.title) session.title = session.cwdLabel;
      }
    }

    if (type === "assistant") {
      applyAssistant(state, record, timestamp);
    } else if (type === "user") {
      applyUser(state, record, timestamp);
    } else if (type === "system") {
      applySystem(state, record, timestamp);
    } else if (type === "ai-title" || type === "custom-title") {
      const title = firstSentence(record.aiTitle ?? record.customTitle, 90);
      if (title) {
        state.title = title;
        session.title = title;
      }
    }
  }
}

/** Derives a snapshot without mutating the state, so later appends resume from clean values. */
export function finalizeClaudeState(state: ClaudeParseState, now: number): SessionProgress {
  let outputTokens = state.retiredOutputTokens;
  for (const tokens of state.outputByMessage.values()) outputTokens += tokens;

  const subagents = [...state.subagents.values()]
    .sort((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0))
    .slice(0, MAX_SUBAGENTS);

  const artifacts = [...state.artifactCandidates.values()]
    .sort((left, right) => right.updatedAt - left.updatedAt || left.name.localeCompare(right.name))
    .slice(0, MAX_SESSION_ARTIFACTS);

  const session: SessionProgress = {
    ...state.session,
    title: state.title ?? state.session.title,
    startedAt: state.session.startedAt ?? state.startedAt,
    subagents,
    artifacts,
    diff: {
      added: state.subagentLines.added + state.editLines.added,
      removed: state.subagentLines.removed + state.editLines.removed,
      files: state.artifactCandidates.size,
    },
    contextUsed:
      state.contextTokens === null
        ? null
        : Math.max(0, Math.min(1, state.contextTokens / CLAUDE_CONTEXT_WINDOW_TOKENS)),
    tokensUsed: state.sawAssistant ? outputTokens + (state.lastInputTokens ?? 0) : null,
  };

  if (
    session.mode === "complete" &&
    session.completedAt &&
    now - session.completedAt > COMPLETE_HOLD_MS
  ) {
    session.mode = "idle";
    session.phase = "대기";
    session.detail = "작업 완료";
  }

  const settled =
    session.mode === "complete" || session.mode === "error" || session.mode === "idle";
  session.stalledSince = detectStall(
    state.lastRecord ? { ...state.lastRecord, settled } : null,
    now,
  );

  return session;
}

export function parseClaudeTranscript(options: {
  content: string;
  sessionId: string;
  cwd?: string | null;
  modifiedAt: number;
  now?: number;
}): SessionProgress {
  const state = createClaudeParseState(options.sessionId, options.cwd ?? null, options.modifiedAt);
  applyClaudeChunk(state, options.content, options.modifiedAt);
  return finalizeClaudeState(state, options.now ?? Date.now());
}
