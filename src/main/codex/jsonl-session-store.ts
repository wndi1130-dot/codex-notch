import { EventEmitter } from "node:events";
import { open, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ArtifactView,
  AttentionRequest,
  DiffSummary,
  PlanStep,
  RateLimitView,
  SessionProgress,
  TimelineStep,
} from "../../shared/contracts";
import { EMPTY_DIFF } from "../../shared/contracts";
import { detectStall } from "../agent-insight";
import { classifyAttentionRequest } from "./attention";
import { SessionTitleStore, type SessionTitleLookup } from "./session-title-store";

const MAX_RECENT_FILES = 30;
const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const HEAD_BYTES = 256 * 1024;
const RECENT_DAY_COUNT = 3;
const COMPLETE_HOLD_MS = 8_000;
const MAX_LIVE_ARTIFACT_SESSIONS = 8;
const MAX_SESSION_ARTIFACTS = 20;
const MAX_APPEND_BYTES = MAX_TAIL_BYTES;
const ACTIVE_POLL_INTERVAL_MS = 1_000;
const ATTENTION_POLL_INTERVAL_MS = 2_000;
const IDLE_POLL_INTERVAL_MS = 5_000;

interface JsonlEnvelope {
  timestamp?: string;
  type?: string;
  payload?: Record<string, unknown>;
}

interface ParsedSession {
  session: SessionProgress;
  rateLimits: RateLimitView[];
  /** Record time of the newest rate-limit record, 0 when the rollout has none. */
  rateLimitsAt: number;
}

interface CachedSession extends ParsedSession {
  filePath: string;
  modifiedAt: number;
  size: number;
  createdAt: number;
  /** Byte offset of the first line that has not been folded into parseState yet. */
  parsedBytes: number;
  parseState: ParseState;
}

export interface StoredSessionTarget {
  session: SessionProgress;
  rolloutPath: string;
}

interface FileCandidate {
  filePath: string;
  modifiedAt: number;
  size: number;
  createdAt: number;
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

function sessionProvenance(payload: Record<string, unknown>): {
  origin: SessionProgress["origin"];
  parentThreadId: string | null;
} {
  const sourceText = asString(payload.source);
  const sourceObject = asObject(payload.source);
  const subagent = sourceObject ? asObject(sourceObject.subagent) : null;
  const threadSpawn = subagent ? asObject(subagent.thread_spawn) : null;
  const parentThreadId =
    asString(payload.parent_thread_id) ?? (threadSpawn ? asString(threadSpawn.parent_thread_id) : null);
  const threadSource = asString(payload.thread_source);
  const originator = asString(payload.originator);

  if (threadSource === "subagent" || subagent) return { origin: "subagent", parentThreadId };
  if (sourceText === "vscode" && originator === "Codex Desktop") {
    return { origin: "desktop", parentThreadId: null };
  }
  if (sourceText === "exec" || originator === "codex_exec") {
    return { origin: "external", parentThreadId };
  }
  return { origin: "unknown", parentThreadId };
}

function normalizeEpoch(value: unknown): number | null {
  const number = asNumber(value);
  if (number === null) return null;
  return number < 10_000_000_000 ? number * 1_000 : number;
}

function recordTime(envelope: JsonlEnvelope, fallback: number): number {
  const timestamp = asString(envelope.timestamp);
  if (!timestamp) return fallback;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function compactText(value: unknown, limit = 180): string {
  const text = asString(value)?.replace(/\s+/g, " ").trim() ?? "";
  if (!text) return "";
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function threadIdFromPath(filePath: string): string {
  const match = path.basename(filePath).match(/([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/i);
  return match?.[1] ?? path.basename(filePath, ".jsonl");
}

/**
 * The notch reports what the agent is doing, not what it is saying. Relaying the
 * assistant's prose turned the headline into a running commentary of the model's
 * reasoning, which is the one thing the user asked not to see. A tool's target is
 * an observation, so that is what the detail line carries.
 */
function toolTarget(payload: Record<string, unknown>): string | null {
  const raw = asString(payload.arguments);
  if (!raw) return null;
  try {
    const parsed = asObject(JSON.parse(raw));
    if (!parsed) return null;
    for (const key of ["path", "file_path", "command", "pattern", "query", "cmd"]) {
      const value = parsed[key];
      const text = Array.isArray(value) ? asString(value[0]) : asString(value);
      if (text) return compactText(text, 72);
    }
  } catch {
    // Not every tool serialises its arguments as JSON.
  }
  return null;
}

function humanizeTool(name: string): string {
  const normalized = name.replace(/^mcp__/, "").replaceAll("_", " ").trim();
  if (!normalized) return "Working";
  return normalized.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function parsePlan(input: string): PlanStep[] {
  try {
    const parsed = JSON.parse(input) as { plan?: Array<{ step?: unknown; status?: unknown }> };
    if (!Array.isArray(parsed.plan)) return [];
    return parsed.plan.flatMap((entry) => {
      const label = compactText(entry.step, 120);
      const status = entry.status;
      if (!label || !["pending", "in_progress", "inProgress", "completed"].includes(String(status))) return [];
      return [
        {
          label,
          status: status === "in_progress" ? "inProgress" : (status as PlanStep["status"]),
        },
      ];
    });
  } catch {
    return [];
  }
}

// A rollout only records ordered progress as plan steps, and none of them carry
// a timestamp of their own, so the timeline mirrors the plan with a null clock.
function timelineFromPlan(plan: PlanStep[]): TimelineStep[] {
  return plan.map((step, index) => ({
    id: `plan-${index}`,
    label: step.label,
    status: step.status,
    at: null,
  }));
}

function diffLineCounts(input: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of input.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}

function diffFromPatch(input: string): { added: number; removed: number; files: number } {
  const counts = diffLineCounts(input);
  let files = 0;
  for (const line of input.split(/\r?\n/)) {
    if (/^\*\*\* (Add|Update|Delete) File:/.test(line)) files += 1;
  }
  return { ...counts, files };
}

interface PatchFileChange {
  kind: "Add" | "Update" | "Delete";
  filePath: string;
}

function patchFileChanges(input: string): PatchFileChange[] {
  const changes: PatchFileChange[] = [];
  for (const line of input.split(/\r?\n/)) {
    const match = line.match(/^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/u);
    if (!match?.[1] || !match[2]) continue;
    changes.push({ kind: match[1] as PatchFileChange["kind"], filePath: match[2] });
  }
  return changes;
}

function artifactKey(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

function resolveArtifactPath(candidate: string, cwd: string | null): string | null {
  let value = candidate.trim().replace(/^<|>$/gu, "");
  if (!value || /^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) return null;
  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep the literal path when it is not URI encoded.
  }
  value = value.replace(/(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)$/iu, "");
  if (!path.isAbsolute(value) && !cwd) return null;
  return path.normalize(path.isAbsolute(value) ? value : path.resolve(cwd!, value));
}

function artifactRelativePath(filePath: string, cwd: string | null): string {
  if (!cwd) return path.basename(filePath);
  const relative = path.relative(cwd, filePath);
  return relative && !relative.startsWith(`..${path.sep}`) && relative !== ".."
    ? relative
    : path.basename(filePath);
}

function localArtifactLinks(message: string): string[] {
  const links: string[] = [];
  const pattern = /\[[^\]]*\]\(\s*<?([A-Za-z]:[\\/][^)\r\n>]+)>?(?:\s+"[^"]*")?\s*\)/gu;
  for (const match of message.matchAll(pattern)) {
    if (match[1]) links.push(match[1].trim());
  }
  return links;
}

function artifactSignature(artifacts: ArtifactView[]): string {
  return JSON.stringify(
    artifacts.map((artifact) => [
      artifact.path,
      artifact.updatedAt,
      artifact.size,
      artifact.exists,
    ]),
  );
}

export async function hydrateSessionArtifacts(
  session: SessionProgress,
  previousArtifacts: ArtifactView[] = [],
): Promise<SessionProgress> {
  const previous = new Map(previousArtifacts.map((artifact) => [artifactKey(artifact.path), artifact]));
  const hydrated: ArtifactView[] = [];

  for (const candidate of session.artifacts) {
    try {
      const info = await stat(candidate.path);
      if (!info.isFile()) continue;
      hydrated.push({
        ...candidate,
        updatedAt: Math.max(candidate.updatedAt, info.mtimeMs),
        size: info.size,
        exists: true,
      });
    } catch {
      const known = previous.get(artifactKey(candidate.path));
      if (!known) continue;
      hydrated.push({
        ...candidate,
        updatedAt: Math.max(candidate.updatedAt, known.updatedAt),
        size: null,
        exists: false,
      });
    }
  }

  hydrated.sort((left, right) => right.updatedAt - left.updatedAt || left.name.localeCompare(right.name));
  const latestArtifact = hydrated[0]?.updatedAt ?? 0;
  return {
    ...session,
    artifacts: hydrated,
    updatedAt: Math.max(session.updatedAt, latestArtifact),
  };
}

function diffFromCompletedPatch(value: unknown): {
  added: number;
  removed: number;
  files: Array<{ filePath: string; source: ArtifactView["source"] }>;
} {
  const changes = asObject(value);
  if (!changes) return { added: 0, removed: 0, files: [] };
  let added = 0;
  let removed = 0;
  const files: Array<{ filePath: string; source: ArtifactView["source"] }> = [];
  for (const [filePath, candidate] of Object.entries(changes)) {
    const change = asObject(candidate);
    const unifiedDiff = asString(change?.unified_diff) ?? "";
    const counts = diffLineCounts(unifiedDiff);
    added += counts.added;
    removed += counts.removed;
    files.push({
      filePath,
      source: /^--- \/dev\/null$/mu.test(unifiedDiff) ? "created" : "changed",
    });
  }
  return { added, removed, files };
}

function parseRateWindow(
  limitId: string,
  limitName: string,
  slot: string,
  fallbackPeriod: "session" | "weekly",
  value: unknown,
): RateLimitView | null {
  const window = asObject(value);
  const usedPercent = asNumber(window?.used_percent) ?? asNumber(window?.usedPercent);
  if (usedPercent === null) return null;
  const windowMinutes =
    asNumber(window?.window_minutes) ?? asNumber(window?.windowDurationMins);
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
    resetsAt: normalizeEpoch(window?.resets_at ?? window?.resetsAt),
    windowMinutes,
  };
}

function parseRateLimits(payload: Record<string, unknown>): RateLimitView[] {
  const limits = asObject(payload.rate_limits);
  if (!limits) return [];
  const limitId = asString(limits.limit_id) ?? "codex";
  const limitName = asString(limits.limit_name) ?? "Codex";
  const primary = parseRateWindow(limitId, limitName, "primary", "session", limits.primary);
  const secondary = parseRateWindow(limitId, limitName, "secondary", "weekly", limits.secondary);
  return [primary, secondary].filter((entry): entry is RateLimitView => entry !== null);
}

function toolCallInput(payload: Record<string, unknown>): string {
  return asString(payload.input) ?? asString(payload.arguments) ?? "";
}

interface ParseState {
  filePath: string;
  modifiedAt: number;
  session: SessionProgress;
  rateLimits: RateLimitView[];
  rateLimitsAt: number;
  legacyDiff: DiffSummary;
  hasCompletedPatch: boolean;
  changedFiles: Set<string>;
  artifactCandidates: Map<string, ArtifactView>;
  pendingCalls: Map<string, AttentionRequest | null>;
  latestReasoningDetail: string | null;
  sessionCwd: string | null;
  /** The newest record seen, and whether it was a tool call nothing answered yet. */
  lastRecord: { at: number; awaitingTool: boolean } | null;
}

function createParseState(filePath: string, modifiedAt: number): ParseState {
  return {
    filePath,
    modifiedAt,
    session: {
      threadId: threadIdFromPath(filePath),
      title: "Codex session",
      cwdLabel: "Codex",
      mode: "idle",
      phase: "Ready",
      detail: "Waiting for Codex activity",
      model: null,
      effort: null,
      startedAt: null,
      updatedAt: modifiedAt,
      completedAt: null,
      plan: [],
      diff: { ...EMPTY_DIFF },
      artifacts: [],
      attention: null,
      origin: "unknown",
      parentThreadId: null,
      access: "localOnly",
      openThreadId: null,
      // Codex spawns subtasks as their own rollouts, so a session never carries a
      // subagent roster, and a rollout never states its context occupancy. The
      // token total does arrive, alongside the rate limits.
      subagents: [],
      timeline: [],
      contextUsed: null,
      tokensUsed: null,
      stalledSince: null,
    },
    rateLimits: [],
    rateLimitsAt: 0,
    legacyDiff: { ...EMPTY_DIFF },
    hasCompletedPatch: false,
    changedFiles: new Set<string>(),
    artifactCandidates: new Map<string, ArtifactView>(),
    pendingCalls: new Map<string, AttentionRequest | null>(),
    latestReasoningDetail: null,
    sessionCwd: null,
    lastRecord: null,
  };
}

/** Folds a run of complete JSONL lines into the state, so appends never replay earlier records. */
function applyParseChunk(state: ParseState, content: string, modifiedAt: number): void {
  state.modifiedAt = Math.max(state.modifiedAt, modifiedAt);
  const session = state.session;
  session.updatedAt = Math.max(session.updatedAt, state.modifiedAt);

  const sourcePriority: Record<ArtifactView["source"], number> = {
    changed: 0,
    created: 1,
    declared: 2,
  };

  const rememberArtifact = (
    candidate: string,
    timestamp: number,
    source: ArtifactView["source"],
  ): void => {
    const filePath = resolveArtifactPath(candidate, state.sessionCwd);
    if (!filePath) return;
    const key = artifactKey(filePath);
    const existing = state.artifactCandidates.get(key);
    state.artifactCandidates.set(key, {
      path: filePath,
      name: path.basename(filePath),
      relativePath: artifactRelativePath(filePath, state.sessionCwd),
      source: existing && sourcePriority[existing.source] > sourcePriority[source]
        ? existing.source
        : source,
      updatedAt: Math.max(timestamp, existing?.updatedAt ?? 0),
      size: existing?.size ?? null,
      exists: existing?.exists ?? false,
    });
  };

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let envelope: JsonlEnvelope;
    try {
      envelope = JSON.parse(line) as JsonlEnvelope;
    } catch {
      continue;
    }
    const payload = envelope.payload ?? {};
    const type = asString(payload.type);
    const timestamp = recordTime(envelope, state.modifiedAt);
    session.updatedAt = Math.max(session.updatedAt, timestamp);
    // Any record breaks the silence; only a tool call leaves it open.
    state.lastRecord = {
      at: timestamp,
      awaitingTool:
        envelope.type === "response_item" &&
        (type === "custom_tool_call" || type === "function_call"),
    };

    if (envelope.type === "session_meta") {
      session.threadId = asString(payload.id) ?? asString(payload.session_id) ?? session.threadId;
      const provenance = sessionProvenance(payload);
      session.origin = provenance.origin;
      session.parentThreadId = provenance.parentThreadId;
      session.access = provenance.origin === "desktop" ? "direct" : "localOnly";
      session.openThreadId = provenance.origin === "desktop" ? session.threadId : null;
      const cwd = asString(payload.cwd);
      if (cwd) {
        state.sessionCwd = path.normalize(cwd);
        session.cwdLabel = path.basename(cwd) || cwd;
        session.title = session.cwdLabel;
      }
      continue;
    }

    if (envelope.type === "turn_context") {
      session.model = asString(payload.model) ?? session.model;
      session.effort = asString(payload.effort) ?? session.effort;
      continue;
    }

    if (envelope.type === "event_msg") {
      if (type === "task_started") {
        session.mode = "thinking";
        session.phase = "Thinking";
        session.detail = "Codex is reading the task";
        session.startedAt = normalizeEpoch(payload.started_at) ?? timestamp;
        session.completedAt = null;
        session.attention = null;
        session.diff = { ...EMPTY_DIFF };
        state.legacyDiff = { ...EMPTY_DIFF };
        state.hasCompletedPatch = false;
        state.changedFiles.clear();
        state.latestReasoningDetail = null;
      } else if (type === "agent_reasoning") {
        // Reasoning is the model's judgement; it is deliberately not surfaced.
        const detail = compactText(payload.text);
        if (detail) state.latestReasoningDetail = detail;
        if (!session.attention) {
          session.mode = "thinking";
          session.phase = "Thinking";
        }
      } else if (type === "agent_message") {
        const message = asString(payload.message) ?? "";
        const detail = compactText(message);
        for (const filePath of localArtifactLinks(message)) {
          rememberArtifact(filePath, timestamp, "declared");
        }
        const isCommentary = asString(payload.phase) === "commentary";
        void detail;
        if (!session.attention && isCommentary) {
          session.mode = "working";
          session.phase = "Working";
        }
      } else if (type === "token_count") {
        const parsed = parseRateLimits(payload);
        if (parsed.length) {
          state.rateLimits = parsed;
          state.rateLimitsAt = Math.max(state.rateLimitsAt, timestamp);
        }
        // `total_token_usage` is the rollout's own running total for the whole
        // session, so the newest record replaces the previous one. Summing the
        // records would count every turn again.
        const totalUsage = asObject(asObject(payload.info)?.total_token_usage);
        const totalTokens = asNumber(totalUsage?.total_tokens);
        if (totalTokens !== null) session.tokensUsed = totalTokens;
      } else if (
        type === "patch_apply_end" &&
        payload.success === true &&
        asString(payload.status) === "completed"
      ) {
        const nextDiff = diffFromCompletedPatch(payload.changes);
        state.hasCompletedPatch = true;
        for (const file of nextDiff.files) {
          state.changedFiles.add(file.filePath);
          rememberArtifact(file.filePath, timestamp, file.source);
        }
        session.diff = {
          added: session.diff.added + nextDiff.added,
          removed: session.diff.removed + nextDiff.removed,
          files: state.changedFiles.size,
        };
      } else if (type === "turn_aborted") {
        session.mode = "error";
        session.phase = "Stopped";
        session.detail = asString(payload.reason) ?? "Session stopped";
        session.completedAt = normalizeEpoch(payload.completed_at) ?? timestamp;
        session.startedAt = session.startedAt ?? normalizeEpoch(payload.started_at);
        session.attention = null;
        state.pendingCalls.clear();
      } else if (type === "task_complete") {
        session.mode = "complete";
        session.phase = "Complete";
        session.detail = "Task finished";
        session.completedAt = normalizeEpoch(payload.completed_at) ?? timestamp;
        session.startedAt = session.startedAt ?? normalizeEpoch(payload.started_at);
        session.attention = null;
        state.pendingCalls.clear();
      }
      continue;
    }

    if (envelope.type !== "response_item" || !type) continue;

    if (type === "custom_tool_call" || type === "function_call") {
      const name = asString(payload.name) ?? "tool";
      const callId = asString(payload.call_id) ?? asString(payload.id) ?? `${name}:${timestamp}`;
      const input = toolCallInput(payload);
      const attention = classifyAttentionRequest({
        callId,
        threadId: session.threadId,
        name,
        input,
        createdAt: timestamp,
      });
      state.pendingCalls.set(callId, attention);

      if (name === "update_plan") {
        const plan = parsePlan(input);
        if (plan.length) session.plan = plan;
      }
      if (name === "apply_patch") {
        const nextDiff = diffFromPatch(input);
        state.legacyDiff = {
          added: state.legacyDiff.added + nextDiff.added,
          removed: state.legacyDiff.removed + nextDiff.removed,
          files: state.legacyDiff.files + nextDiff.files,
        };
        for (const change of patchFileChanges(input)) {
          rememberArtifact(
            change.filePath,
            timestamp,
            change.kind === "Add" ? "created" : "changed",
          );
        }
      }

      if (attention) {
        session.attention = attention;
        session.mode = "waiting";
        session.phase = attention.label;
        session.detail = attention.detail ?? "Open Codex to continue";
      } else {
        session.mode = "working";
        session.phase = humanizeTool(name);
        session.detail = toolTarget(payload) ?? humanizeTool(name);
      }
    } else if (type === "custom_tool_call_output" || type === "function_call_output") {
      const callId = asString(payload.call_id) ?? asString(payload.id);
      if (!callId) continue;
      const resolvedAttention = state.pendingCalls.get(callId);
      state.pendingCalls.delete(callId);
      if (resolvedAttention && session.attention?.id === callId) {
        session.attention = null;
        session.mode = "working";
        session.phase = "Working";
        session.detail = "Codex resumed the task";
      }
    }
  }
}

/** Derives a snapshot without mutating the state, so later appends resume from clean values. */
function finalizeParseState(state: ParseState, now: number): ParsedSession {
  const useLegacyDiff =
    !state.hasCompletedPatch &&
    Boolean(state.legacyDiff.added || state.legacyDiff.removed || state.legacyDiff.files);
  const session: SessionProgress = {
    ...state.session,
    diff: useLegacyDiff ? { ...state.legacyDiff } : { ...state.session.diff },
    artifacts: [...state.artifactCandidates.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt || left.name.localeCompare(right.name))
      .slice(0, MAX_SESSION_ARTIFACTS),
    timeline: timelineFromPlan(state.session.plan),
  };

  if (session.mode === "complete" && session.completedAt && now - session.completedAt > COMPLETE_HOLD_MS) {
    session.mode = "idle";
    session.phase = "Ready";
    session.detail = "Task complete";
  }

  const settled =
    session.completedAt !== null ||
    session.mode === "complete" ||
    session.mode === "error" ||
    session.mode === "idle";
  session.stalledSince = detectStall(
    state.lastRecord ? { ...state.lastRecord, settled } : null,
    now,
  );

  return { session, rateLimits: state.rateLimits, rateLimitsAt: state.rateLimitsAt };
}

export function parseSessionJsonl(options: {
  content: string;
  filePath: string;
  modifiedAt: number;
  now?: number;
}): ParsedSession {
  const state = createParseState(options.filePath, options.modifiedAt);
  applyParseChunk(state, options.content, options.modifiedAt);
  return finalizeParseState(state, options.now ?? Date.now());
}

/**
 * Reads a rollout and reports how far into the file the returned text reaches.
 *
 * The caller stores that offset as the incremental parse cursor, so it has to
 * describe the real file — not the size observed at stat time, which can already
 * be stale by the time the read happens. Returning a short offset would make the
 * next poll replay records that were parsed here, double-counting the diff.
 */
async function readWindow(
  filePath: string,
  size: number,
): Promise<{ text: string; consumedBytes: number }> {
  if (size <= MAX_TAIL_BYTES + HEAD_BYTES) {
    const whole = await readFile(filePath, "utf8");
    const lastBreak = whole.lastIndexOf("\n");
    if (lastBreak < 0) return { text: "", consumedBytes: 0 };
    const text = whole.slice(0, lastBreak + 1);
    return { text, consumedBytes: Buffer.byteLength(text, "utf8") };
  }

  const handle = await open(filePath, "r");
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    const tail = Buffer.alloc(MAX_TAIL_BYTES);
    const tailStart = size - MAX_TAIL_BYTES;
    const headRead = await handle.read(head, 0, head.length, 0);
    const tailRead = await handle.read(tail, 0, tail.length, tailStart);
    const tailBuffer = tail.subarray(0, tailRead.bytesRead);
    const lastBreak = tailBuffer.lastIndexOf(0x0a);
    if (lastBreak < 0) return { text: "", consumedBytes: 0 };

    const tailText = tailBuffer.subarray(0, lastBreak + 1).toString("utf8");
    const firstBreak = tailText.indexOf("\n");
    return {
      text: `${head.subarray(0, headRead.bytesRead).toString("utf8")}\n${
        firstBreak >= 0 ? tailText.slice(firstBreak + 1) : tailText
      }`,
      consumedBytes: tailStart + lastBreak + 1,
    };
  } finally {
    await handle.close();
  }
}

function recentDateParts(): Array<{ year: string; month: string; day: string }> {
  const parts = [];
  for (let offset = 0; offset < RECENT_DAY_COUNT; offset += 1) {
    const date = new Date();
    date.setDate(date.getDate() - offset);
    parts.push({
      year: String(date.getFullYear()),
      month: String(date.getMonth() + 1).padStart(2, "0"),
      day: String(date.getDate()).padStart(2, "0"),
    });
  }
  return parts;
}

/** Rollout names embed their start time as a fixed-width, lexicographically sortable stamp. */
function rolloutStamp(name: string): string | null {
  return name.match(/^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-/u)?.[1] ?? null;
}

async function listCandidates(root: string, keepPaths: ReadonlySet<string>): Promise<FileCandidate[]> {
  const names: Array<{ filePath: string; stamp: string | null }> = [];
  for (const date of recentDateParts()) {
    const directory = path.join(root, date.year, date.month, date.day);
    let entries: string[] = [];
    try {
      entries = await readdir(directory);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith(".jsonl")) continue;
      names.push({ filePath: path.join(directory, name), stamp: rolloutStamp(name) });
    }
  }

  // Cut to the newest rollouts by name first; only the survivors are worth a stat call.
  names.sort((left, right) => {
    if (left.stamp === right.stamp) return right.filePath.localeCompare(left.filePath);
    if (left.stamp === null) return 1;
    if (right.stamp === null) return -1;
    return right.stamp.localeCompare(left.stamp);
  });

  // The name stamp is the session *start*, not its last write. A rollout that
  // began days ago but is still being appended to would fall off the cut and
  // then be evicted from the cache, hiding a live session. Anything already
  // cached stays in the stat set so an active session can never drop out.
  const selected = names.slice(0, MAX_RECENT_FILES);
  const chosen = new Set(selected.map((entry) => entry.filePath));
  for (const entry of names) {
    if (chosen.has(entry.filePath) || !keepPaths.has(entry.filePath)) continue;
    chosen.add(entry.filePath);
    selected.push(entry);
  }

  const candidates: FileCandidate[] = [];
  for (const entry of selected) {
    try {
      const info = await stat(entry.filePath);
      candidates.push({
        filePath: entry.filePath,
        modifiedAt: info.mtimeMs,
        size: info.size,
        createdAt: info.birthtimeMs,
      });
    } catch {
      // A rollout can move or close between readdir and stat.
    }
  }
  return candidates.sort((left, right) => right.modifiedAt - left.modifiedAt);
}

async function readAppendedLines(
  filePath: string,
  from: number,
  to: number,
): Promise<{ text: string; parsedBytes: number }> {
  const length = to - from;
  if (length <= 0) return { text: "", parsedBytes: from };

  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, from);
    const chunk = buffer.subarray(0, bytesRead);
    const lastBreak = chunk.lastIndexOf(0x0a);
    if (lastBreak < 0) return { text: "", parsedBytes: from };
    return {
      text: chunk.subarray(0, lastBreak).toString("utf8"),
      parsedBytes: from + lastBreak + 1,
    };
  } finally {
    await handle.close();
  }
}

export class JsonlSessionStore extends EventEmitter {
  readonly #root: string;
  readonly #titleStore: SessionTitleLookup;
  readonly #cache = new Map<string, CachedSession>();
  #timer: NodeJS.Timeout | null = null;
  // Each start() opens a new generation. A tick that was already awaiting poll()
  // when stop() ran belongs to the old generation and must not reschedule, or a
  // stop()/start() pair would leave two timer chains polling forever.
  #generation = 0;
  #polling = false;
  #running = false;
  #activeIntervalMs = ACTIVE_POLL_INTERVAL_MS;

  constructor(
    root = path.join(os.homedir(), ".codex", "sessions"),
    titleStore: SessionTitleLookup = new SessionTitleStore(),
  ) {
    super();
    this.#root = root;
    this.#titleStore = titleStore;
  }

  /** The rollout directory itself is the evidence that Codex was ever installed here. */
  get root(): string {
    return this.#root;
  }

  start(intervalMs = ACTIVE_POLL_INTERVAL_MS): void {
    if (this.#running) return;
    this.#running = true;
    this.#activeIntervalMs = intervalMs;
    this.#generation += 1;
    void this.#tick(this.#generation);
  }

  stop(): void {
    this.#running = false;
    this.#generation += 1;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  /** Takes effect from the next poll; a folded notch asks for a slower one. */
  setActiveInterval(intervalMs: number): void {
    this.#activeIntervalMs = intervalMs;
  }

  snapshots(): ParsedSession[] {
    return [...this.#cache.values()]
      .sort((left, right) => right.session.updatedAt - left.session.updatedAt)
      .map(({ session, rateLimits, rateLimitsAt }) => ({ session, rateLimits, rateLimitsAt }));
  }

  controlTarget(threadId: string): StoredSessionTarget | null {
    const cached = [...this.#cache.values()].find((entry) => entry.session.threadId === threadId);
    return cached ? { session: cached.session, rolloutPath: cached.filePath } : null;
  }

  async poll(): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    let changed = false;
    try {
      const titles = await this.#titleStore.titles();
      const candidates = await listCandidates(this.#root, new Set(this.#cache.keys()));
      const currentPaths = new Set(candidates.map((candidate) => candidate.filePath));
      for (const key of this.#cache.keys()) {
        if (!currentPaths.has(key)) {
          this.#cache.delete(key);
          changed = true;
        }
      }

      for (const [index, candidate] of candidates.entries()) {
        const cached = this.#cache.get(candidate.filePath);
        if (cached && cached.modifiedAt === candidate.modifiedAt && cached.size === candidate.size) {
          const indexedTitle = titles.get(cached.session.threadId);
          let refreshedSession = indexedTitle && indexedTitle !== cached.session.title
            ? { ...cached.session, title: indexedTitle }
            : cached.session;
          if (index < MAX_LIVE_ARTIFACT_SESSIONS && cached.session.artifacts.length) {
            refreshedSession = await hydrateSessionArtifacts(refreshedSession, cached.session.artifacts);
          }
          const titleChanged = refreshedSession.title !== cached.session.title;
          const artifactsChanged =
            artifactSignature(refreshedSession.artifacts) !== artifactSignature(cached.session.artifacts);
          if (titleChanged || artifactsChanged) {
            this.#cache.set(candidate.filePath, { ...cached, session: refreshedSession });
            changed = true;
          } else if (refreshedSession !== cached.session) {
            // Same content, fresh object: keep it cached but do not announce a change.
            this.#cache.set(candidate.filePath, { ...cached, session: refreshedSession });
          }
          continue;
        }
        try {
          const read = await this.#readSession(candidate, cached);
          const parsed = finalizeParseState(read.state, Date.now());
          const indexedTitle = titles.get(parsed.session.threadId);
          const namedSession = indexedTitle ? { ...parsed.session, title: indexedTitle } : parsed.session;
          const session = await hydrateSessionArtifacts(namedSession, cached?.session.artifacts);
          this.#cache.set(candidate.filePath, {
            filePath: candidate.filePath,
            modifiedAt: candidate.modifiedAt,
            size: candidate.size,
            createdAt: candidate.createdAt,
            parsedBytes: read.parsedBytes,
            parseState: read.state,
            session,
            rateLimits: parsed.rateLimits,
            rateLimitsAt: parsed.rateLimitsAt,
          });
          changed = true;
        } catch {
          // Keep the previous snapshot when a file is temporarily locked or incomplete.
        }
      }
    } finally {
      this.#polling = false;
    }
    if (changed) this.emit("change", this.snapshots());
  }

  /** Reads only the bytes appended since the last parse, and falls back to a full window otherwise. */
  async #readSession(
    candidate: FileCandidate,
    cached: CachedSession | undefined,
  ): Promise<{ state: ParseState; parsedBytes: number }> {
    const replaced =
      !cached ||
      candidate.size < cached.size ||
      candidate.size < cached.parsedBytes ||
      candidate.createdAt !== cached.createdAt;
    if (cached && !replaced && candidate.size - cached.parsedBytes <= MAX_APPEND_BYTES) {
      const appended = await readAppendedLines(candidate.filePath, cached.parsedBytes, candidate.size);
      applyParseChunk(cached.parseState, appended.text, candidate.modifiedAt);
      // Advance the offset immediately so a later failure cannot replay these records.
      cached.parsedBytes = appended.parsedBytes;
      return { state: cached.parseState, parsedBytes: appended.parsedBytes };
    }

    const window = await readWindow(candidate.filePath, candidate.size);
    const state = createParseState(candidate.filePath, candidate.modifiedAt);
    applyParseChunk(state, window.text, candidate.modifiedAt);
    return { state, parsedBytes: window.consumedBytes };
  }

  async #tick(generation: number): Promise<void> {
    try {
      await this.poll();
    } finally {
      if (this.#running && generation === this.#generation) {
        this.#timer = setTimeout(() => void this.#tick(generation), this.#nextIntervalMs());
      }
    }
  }

  #nextIntervalMs(): number {
    let attention = false;
    for (const entry of this.#cache.values()) {
      if (entry.session.mode === "thinking" || entry.session.mode === "working") {
        return this.#activeIntervalMs;
      }
      if (entry.session.attention) attention = true;
    }
    return Math.max(
      this.#activeIntervalMs,
      attention ? ATTENTION_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS,
    );
  }
}
