import { EventEmitter } from "node:events";
import { open, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ArtifactView,
  AttentionRequest,
  PlanStep,
  RateLimitView,
  SessionProgress,
} from "../../shared/contracts";
import { EMPTY_DIFF } from "../../shared/contracts";
import { classifyAttentionRequest } from "./attention";
import { SessionTitleStore, type SessionTitleLookup } from "./session-title-store";

const MAX_RECENT_FILES = 30;
const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const HEAD_BYTES = 256 * 1024;
const RECENT_DAY_COUNT = 3;
const COMPLETE_HOLD_MS = 8_000;
const MAX_LIVE_ARTIFACT_SESSIONS = 8;

interface JsonlEnvelope {
  timestamp?: string;
  type?: string;
  payload?: Record<string, unknown>;
}

interface ParsedSession {
  session: SessionProgress;
  rateLimits: RateLimitView[];
}

interface CachedSession extends ParsedSession {
  filePath: string;
  modifiedAt: number;
  size: number;
}

export interface StoredSessionTarget {
  session: SessionProgress;
  rolloutPath: string;
}

interface FileCandidate {
  filePath: string;
  modifiedAt: number;
  size: number;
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

export function parseSessionJsonl(options: {
  content: string;
  filePath: string;
  modifiedAt: number;
  now?: number;
}): ParsedSession {
  const now = options.now ?? Date.now();
  const pendingCalls = new Map<string, AttentionRequest | null>();
  let latestReasoningDetail: string | null = null;
  const fallbackId = threadIdFromPath(options.filePath);
  const session: SessionProgress = {
    threadId: fallbackId,
    title: "Codex session",
    cwdLabel: "Codex",
    mode: "idle",
    phase: "Ready",
    detail: "Waiting for Codex activity",
    model: null,
    effort: null,
    startedAt: null,
    updatedAt: options.modifiedAt,
    completedAt: null,
    plan: [],
    diff: { ...EMPTY_DIFF },
    artifacts: [],
    attention: null,
    origin: "unknown",
    parentThreadId: null,
    access: "localOnly",
    openThreadId: null,
  };
  let rateLimits: RateLimitView[] = [];
  let legacyDiff = { ...EMPTY_DIFF };
  let hasCompletedPatch = false;
  const changedFiles = new Set<string>();
  const artifactCandidates = new Map<string, ArtifactView>();
  let sessionCwd: string | null = null;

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
    const filePath = resolveArtifactPath(candidate, sessionCwd);
    if (!filePath) return;
    const key = artifactKey(filePath);
    const existing = artifactCandidates.get(key);
    artifactCandidates.set(key, {
      path: filePath,
      name: path.basename(filePath),
      relativePath: artifactRelativePath(filePath, sessionCwd),
      source: existing && sourcePriority[existing.source] > sourcePriority[source]
        ? existing.source
        : source,
      updatedAt: Math.max(timestamp, existing?.updatedAt ?? 0),
      size: existing?.size ?? null,
      exists: existing?.exists ?? false,
    });
  };

  for (const line of options.content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let envelope: JsonlEnvelope;
    try {
      envelope = JSON.parse(line) as JsonlEnvelope;
    } catch {
      continue;
    }
    const payload = envelope.payload ?? {};
    const type = asString(payload.type);
    const timestamp = recordTime(envelope, options.modifiedAt);
    session.updatedAt = Math.max(session.updatedAt, timestamp);

    if (envelope.type === "session_meta") {
      session.threadId = asString(payload.id) ?? asString(payload.session_id) ?? session.threadId;
      const provenance = sessionProvenance(payload);
      session.origin = provenance.origin;
      session.parentThreadId = provenance.parentThreadId;
      session.access = provenance.origin === "desktop" ? "direct" : "localOnly";
      session.openThreadId = provenance.origin === "desktop" ? session.threadId : null;
      const cwd = asString(payload.cwd);
      if (cwd) {
        sessionCwd = path.normalize(cwd);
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
        legacyDiff = { ...EMPTY_DIFF };
        hasCompletedPatch = false;
        changedFiles.clear();
        latestReasoningDetail = null;
      } else if (type === "agent_reasoning") {
        const detail = compactText(payload.text);
        if (detail) {
          session.detail = detail;
          latestReasoningDetail = detail;
        }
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
        if (detail && (!isCommentary || !latestReasoningDetail)) session.detail = detail;
        if (!session.attention && isCommentary) {
          session.mode = "working";
          session.phase = "Working";
        }
      } else if (type === "token_count") {
        const parsed = parseRateLimits(payload);
        if (parsed.length) rateLimits = parsed;
      } else if (
        type === "patch_apply_end" &&
        payload.success === true &&
        asString(payload.status) === "completed"
      ) {
        const nextDiff = diffFromCompletedPatch(payload.changes);
        hasCompletedPatch = true;
        for (const file of nextDiff.files) {
          changedFiles.add(file.filePath);
          rememberArtifact(file.filePath, timestamp, file.source);
        }
        session.diff = {
          added: session.diff.added + nextDiff.added,
          removed: session.diff.removed + nextDiff.removed,
          files: changedFiles.size,
        };
      } else if (type === "turn_aborted") {
        session.mode = "error";
        session.phase = "Stopped";
        session.detail = asString(payload.reason) ?? "Session stopped";
        session.completedAt = normalizeEpoch(payload.completed_at) ?? timestamp;
        session.startedAt = session.startedAt ?? normalizeEpoch(payload.started_at);
        session.attention = null;
        pendingCalls.clear();
      } else if (type === "task_complete") {
        session.mode = "complete";
        session.phase = "Complete";
        session.detail = "Task finished";
        session.completedAt = normalizeEpoch(payload.completed_at) ?? timestamp;
        session.startedAt = session.startedAt ?? normalizeEpoch(payload.started_at);
        session.attention = null;
        pendingCalls.clear();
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
      pendingCalls.set(callId, attention);

      if (name === "update_plan") {
        const plan = parsePlan(input);
        if (plan.length) session.plan = plan;
      }
      if (name === "apply_patch") {
        const nextDiff = diffFromPatch(input);
        legacyDiff = {
          added: legacyDiff.added + nextDiff.added,
          removed: legacyDiff.removed + nextDiff.removed,
          files: legacyDiff.files + nextDiff.files,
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
      }
    } else if (type === "custom_tool_call_output" || type === "function_call_output") {
      const callId = asString(payload.call_id) ?? asString(payload.id);
      if (!callId) continue;
      const resolvedAttention = pendingCalls.get(callId);
      pendingCalls.delete(callId);
      if (resolvedAttention && session.attention?.id === callId) {
        session.attention = null;
        session.mode = "working";
        session.phase = "Working";
        session.detail = latestReasoningDetail ?? "Codex resumed the task";
      }
    }
  }

  if (!hasCompletedPatch && (legacyDiff.added || legacyDiff.removed || legacyDiff.files)) {
    session.diff = legacyDiff;
  }

  session.artifacts = [...artifactCandidates.values()].sort(
    (left, right) => right.updatedAt - left.updatedAt || left.name.localeCompare(right.name),
  );

  if (session.mode === "complete" && session.completedAt && now - session.completedAt > COMPLETE_HOLD_MS) {
    session.mode = "idle";
    session.phase = "Ready";
    session.detail = "Task complete";
  }

  return { session, rateLimits };
}

async function readWindow(filePath: string, size: number): Promise<string> {
  if (size <= MAX_TAIL_BYTES + HEAD_BYTES) return readFile(filePath, "utf8");

  const handle = await open(filePath, "r");
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    const tail = Buffer.alloc(MAX_TAIL_BYTES);
    const headRead = await handle.read(head, 0, head.length, 0);
    const tailRead = await handle.read(tail, 0, tail.length, size - MAX_TAIL_BYTES);
    const tailText = tail.subarray(0, tailRead.bytesRead).toString("utf8");
    const firstBreak = tailText.indexOf("\n");
    return `${head.subarray(0, headRead.bytesRead).toString("utf8")}\n${
      firstBreak >= 0 ? tailText.slice(firstBreak + 1) : tailText
    }`;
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

async function listCandidates(root: string): Promise<FileCandidate[]> {
  const candidates: FileCandidate[] = [];
  for (const date of recentDateParts()) {
    const directory = path.join(root, date.year, date.month, date.day);
    let names: string[] = [];
    try {
      names = await readdir(directory);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const filePath = path.join(directory, name);
      try {
        const info = await stat(filePath);
        candidates.push({ filePath, modifiedAt: info.mtimeMs, size: info.size });
      } catch {
        // A rollout can move or close between readdir and stat.
      }
    }
  }
  return candidates.sort((left, right) => right.modifiedAt - left.modifiedAt).slice(0, MAX_RECENT_FILES);
}

export class JsonlSessionStore extends EventEmitter {
  readonly #root: string;
  readonly #titleStore: SessionTitleLookup;
  readonly #cache = new Map<string, CachedSession>();
  #timer: NodeJS.Timeout | null = null;
  #polling = false;

  constructor(
    root = path.join(os.homedir(), ".codex", "sessions"),
    titleStore: SessionTitleLookup = new SessionTitleStore(),
  ) {
    super();
    this.#root = root;
    this.#titleStore = titleStore;
  }

  start(intervalMs = 1_000): void {
    if (this.#timer) return;
    void this.poll();
    this.#timer = setInterval(() => void this.poll(), intervalMs);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  snapshots(): ParsedSession[] {
    return [...this.#cache.values()]
      .sort((left, right) => right.session.updatedAt - left.session.updatedAt)
      .map(({ session, rateLimits }) => ({ session, rateLimits }));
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
      const candidates = await listCandidates(this.#root);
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
          if (artifactSignature(refreshedSession.artifacts) !== artifactSignature(cached.session.artifacts)) {
            this.#cache.set(candidate.filePath, { ...cached, session: refreshedSession });
            changed = true;
          } else if (refreshedSession !== cached.session) {
            this.#cache.set(candidate.filePath, { ...cached, session: refreshedSession });
            changed = true;
          }
          continue;
        }
        try {
          const content = await readWindow(candidate.filePath, candidate.size);
          const parsed = parseSessionJsonl({
            content,
            filePath: candidate.filePath,
            modifiedAt: candidate.modifiedAt,
          });
          const indexedTitle = titles.get(parsed.session.threadId);
          const namedSession = indexedTitle ? { ...parsed.session, title: indexedTitle } : parsed.session;
          const session = await hydrateSessionArtifacts(namedSession, cached?.session.artifacts);
          this.#cache.set(candidate.filePath, { ...candidate, ...parsed, session });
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
}
