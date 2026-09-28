import { EventEmitter } from "node:events";
import { open, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ArtifactView,
  PlanStep,
  SessionProgress,
  SubagentUse,
  TimelineStep,
} from "../../shared/contracts";
import {
  applyClaudeChunk,
  createClaudeParseState,
  finalizeClaudeState,
  type ClaudeParseState,
} from "./claude-transcript";

const MAX_TAIL_BYTES = 8 * 1024 * 1024;
const HEAD_BYTES = 256 * 1024;
const MAX_APPEND_BYTES = MAX_TAIL_BYTES;
const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
const MAX_TIMELINE_STEPS = 60;
const MAX_WORKFLOW_DIRS = 8;
const MAX_LIVE_ARTIFACT_SESSIONS = 8;
const ACTIVE_POLL_INTERVAL_MS = 1_000;
const IDLE_POLL_INTERVAL_MS = 5_000;

export interface ClaudeRegistryEntry {
  pid: number;
  sessionId: string;
  cwd: string | null;
  startedAt: number | null;
  version: string | null;
  entrypoint: string | null;
  name: string | null;
}

interface CachedClaudeSession {
  sessionId: string;
  filePath: string | null;
  modifiedAt: number;
  size: number;
  parsedBytes: number;
  state: ClaudeParseState | null;
  session: SessionProgress;
  todoSignature: string;
  timeline: TimelineStep[];
  workflowSignature: string;
  workflowAgents: SubagentUse[];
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

/**
 * A stale registry file outlives the process that wrote it, so liveness needs the
 * pid itself. EPERM means the pid exists under another owner.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Forward-only reproduction of the project directory name. The encoding is lossy,
 * so a hit is verified by finding the transcript inside, and a miss falls back to
 * a scan instead of trying to reverse the name.
 */
export function encodeProjectDirectory(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/gu, "-");
}

export function parseRegistryEntry(raw: string): ClaudeRegistryEntry | null {
  let parsed: Record<string, unknown> | null;
  try {
    parsed = asObject(JSON.parse(raw));
  } catch {
    return null;
  }
  if (!parsed) return null;
  const pid = asNumber(parsed.pid);
  const sessionId = asString(parsed.sessionId);
  if (pid === null || !sessionId) return null;
  return {
    pid,
    sessionId,
    cwd: asString(parsed.cwd),
    startedAt: asNumber(parsed.startedAt),
    version: asString(parsed.version),
    entrypoint: asString(parsed.entrypoint),
    name: asString(parsed.name),
  };
}

function todoStatus(value: unknown): TimelineStep["status"] | null {
  const status = asString(value);
  if (status === "in_progress") return "inProgress";
  if (status === "pending" || status === "completed") return status;
  return null;
}

export function mapTodoFiles(
  files: Array<{ name: string; content: string; at: number }>,
): TimelineStep[] {
  const ordered = [...files].sort((left, right) => {
    const leftIndex = Number.parseInt(left.name, 10);
    const rightIndex = Number.parseInt(right.name, 10);
    if (Number.isFinite(leftIndex) && Number.isFinite(rightIndex) && leftIndex !== rightIndex) {
      return leftIndex - rightIndex;
    }
    return left.name.localeCompare(right.name);
  });

  const steps: TimelineStep[] = [];
  for (const file of ordered) {
    if (steps.length >= MAX_TIMELINE_STEPS) break;
    let parsed: Record<string, unknown> | null;
    try {
      parsed = asObject(JSON.parse(file.content));
    } catch {
      continue;
    }
    if (!parsed) continue;
    const status = todoStatus(parsed.status);
    const label = asString(parsed.subject) ?? asString(parsed.activeForm);
    if (!status || !label) continue;
    steps.push({
      id: `todo:${asString(parsed.id) ?? path.basename(file.name, ".json")}`,
      label: label.replace(/\s+/gu, " ").trim().slice(0, 120),
      status,
      at: file.at,
    });
  }
  return steps;
}

export function timelineToPlan(timeline: TimelineStep[]): PlanStep[] {
  return timeline.map((step) => ({ label: step.label, status: step.status }));
}

/** A workflow agent is live while its journal holds a `started` without a `result`. */
export function runningWorkflowAgents(journal: string): string[] {
  const started: string[] = [];
  const finished = new Set<string>();
  for (const line of journal.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let record: Record<string, unknown> | null;
    try {
      record = asObject(JSON.parse(line));
    } catch {
      continue;
    }
    const agentId = record ? asString(record.agentId) : null;
    if (!record || !agentId) continue;
    const type = asString(record.type);
    if (type === "started") started.push(agentId);
    else if (type === "result") finished.add(agentId);
  }
  return started.filter((agentId) => !finished.has(agentId));
}

function workflowSubagent(agentId: string): SubagentUse {
  return {
    id: agentId,
    label: `병렬 작업 ${agentId.slice(0, 8)}`,
    agentType: "workflow",
    model: null,
    state: "running",
    startedAt: null,
    durationMs: null,
    totalTokens: null,
    toolUseCount: null,
  };
}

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

async function hydrateArtifacts(session: SessionProgress): Promise<SessionProgress> {
  if (!session.artifacts.length) return session;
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
      hydrated.push({ ...candidate, size: null, exists: false });
    }
  }
  hydrated.sort((left, right) => right.updatedAt - left.updatedAt || left.name.localeCompare(right.name));
  return { ...session, artifacts: hydrated };
}

export class ClaudeSessionStore extends EventEmitter {
  readonly #home: string;
  readonly #sessionsRoot: string;
  readonly #projectsRoot: string;
  readonly #tasksRoot: string;
  readonly #isAlive: (pid: number) => boolean;
  readonly #cache = new Map<string, CachedClaudeSession>();
  #timer: NodeJS.Timeout | null = null;
  // Each start() opens a new generation, so a tick awaiting poll() when stop()
  // ran cannot reschedule and leave two timer chains alive.
  #generation = 0;
  #polling = false;
  #running = false;
  #activeIntervalMs = ACTIVE_POLL_INTERVAL_MS;
  #signature = "";
  #liveRegistryCount = 0;

  constructor(options: { home?: string; isProcessAlive?: (pid: number) => boolean } = {}) {
    super();
    this.#home = options.home ?? path.join(os.homedir(), ".claude");
    this.#sessionsRoot = path.join(this.#home, "sessions");
    this.#projectsRoot = path.join(this.#home, "projects");
    this.#tasksRoot = path.join(this.#home, "tasks");
    this.#isAlive = options.isProcessAlive ?? isProcessAlive;
  }

  get projectsRoot(): string {
    return this.#projectsRoot;
  }

  /**
   * Number of currently live Claude registry sessions from the last completed poll.
   *
   * This is deliberately separate from `sessions()`: the latter is a parsed/cache view
   * used for rendering, while process-gating needs the registry's PID liveness result.
   */
  get liveRegistryCount(): number {
    return this.#liveRegistryCount;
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

  sessions(): SessionProgress[] {
    return [...this.#cache.values()]
      .map((entry) => entry.session)
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  async poll(): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    let liveChanged = false;
    try {
      const live = await this.#liveSessions();
      liveChanged = live.size !== this.#liveRegistryCount;
      this.#liveRegistryCount = live.size;
      for (const key of this.#cache.keys()) {
        if (!live.has(key)) this.#cache.delete(key);
      }
      let index = 0;
      for (const entry of live.values()) {
        try {
          await this.#refresh(entry, index);
        } catch {
          // Keep the previous snapshot when a file is briefly locked or half-written.
        }
        index += 1;
      }
    } finally {
      this.#polling = false;
    }

    const sessions = this.sessions();
    const signature = JSON.stringify(sessions);
    if (liveChanged || signature !== this.#signature) {
      this.#signature = signature;
      this.emit("change", sessions);
    }
  }

  async #liveSessions(): Promise<Map<string, ClaudeRegistryEntry>> {
    let names: string[] = [];
    try {
      names = await readdir(this.#sessionsRoot);
    } catch {
      return new Map();
    }

    const live = new Map<string, ClaudeRegistryEntry>();
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      let raw: string;
      try {
        raw = await readFile(path.join(this.#sessionsRoot, name), "utf8");
      } catch {
        continue;
      }
      const entry = parseRegistryEntry(raw);
      if (!entry || !this.#isAlive(entry.pid)) continue;
      const known = live.get(entry.sessionId);
      // A resumed session can leave an older registry file behind.
      if (known && (known.startedAt ?? 0) >= (entry.startedAt ?? 0)) continue;
      live.set(entry.sessionId, entry);
    }
    return live;
  }

  async #refresh(entry: ClaudeRegistryEntry, index: number): Promise<void> {
    const cached = this.#cache.get(entry.sessionId);
    const filePath = await this.#transcriptPath(entry, cached?.filePath ?? null);
    const now = Date.now();

    if (!filePath) {
      this.#cache.set(entry.sessionId, {
        sessionId: entry.sessionId,
        filePath: null,
        modifiedAt: 0,
        size: 0,
        parsedBytes: 0,
        state: null,
        session: this.#registrySession(entry, cached?.session ?? null, now),
        todoSignature: "",
        timeline: [],
        workflowSignature: "",
        workflowAgents: [],
      });
      return;
    }

    const info = await stat(filePath);
    const changed =
      !cached ||
      cached.filePath !== filePath ||
      cached.modifiedAt !== info.mtimeMs ||
      cached.size !== info.size;

    let state = cached?.state ?? null;
    let parsedBytes = cached?.parsedBytes ?? 0;
    if (changed || !state) {
      const replaced =
        !cached ||
        !state ||
        cached.filePath !== filePath ||
        info.size < cached.size ||
        info.size < cached.parsedBytes;
      if (!replaced && state && info.size - parsedBytes <= MAX_APPEND_BYTES) {
        const appended = await readAppendedLines(filePath, parsedBytes, info.size);
        applyClaudeChunk(state, appended.text, info.mtimeMs);
        // Advance the offset immediately so a later failure cannot replay records.
        parsedBytes = appended.parsedBytes;
      } else {
        const window = await readWindow(filePath, info.size);
        state = createClaudeParseState(entry.sessionId, entry.cwd, info.mtimeMs);
        applyClaudeChunk(state, window.text, info.mtimeMs);
        parsedBytes = window.consumedBytes;
      }
    }
    if (!state) return;

    const todos = await this.#readTimeline(entry.sessionId, cached);
    const workflows = await this.#readWorkflowAgents(entry.sessionId, filePath, cached);

    let session = finalizeClaudeState(state, now);
    if (entry.startedAt !== null) session.startedAt = entry.startedAt;
    session.timeline = todos.timeline;
    session.plan = timelineToPlan(todos.timeline);
    if (workflows.agents.length) {
      const known = new Set(session.subagents.map((agent) => agent.id));
      session.subagents = [
        ...session.subagents,
        ...workflows.agents.filter((agent) => !known.has(agent.id)),
      ];
    }
    if (index < MAX_LIVE_ARTIFACT_SESSIONS) session = await hydrateArtifacts(session);

    this.#cache.set(entry.sessionId, {
      sessionId: entry.sessionId,
      filePath,
      modifiedAt: info.mtimeMs,
      size: info.size,
      parsedBytes,
      state,
      session,
      todoSignature: todos.signature,
      timeline: todos.timeline,
      workflowSignature: workflows.signature,
      workflowAgents: workflows.agents,
    });
  }

  #registrySession(
    entry: ClaudeRegistryEntry,
    previous: SessionProgress | null,
    now: number,
  ): SessionProgress {
    if (previous) return previous;
    const label = entry.cwd ? path.basename(entry.cwd) || entry.cwd : "Claude";
    return {
      threadId: entry.sessionId,
      title: label,
      cwdLabel: label,
      mode: "idle",
      phase: "대기",
      detail: "Claude 활동 대기 중",
      model: null,
      effort: null,
      startedAt: entry.startedAt,
      updatedAt: entry.startedAt ?? now,
      completedAt: null,
      plan: [],
      diff: { added: 0, removed: 0, files: 0 },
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

  async #transcriptPath(
    entry: ClaudeRegistryEntry,
    cachedPath: string | null,
  ): Promise<string | null> {
    const fileName = `${entry.sessionId}.jsonl`;
    if (cachedPath) {
      try {
        await stat(cachedPath);
        return cachedPath;
      } catch {
        // The transcript moved; fall through to a fresh lookup.
      }
    }

    if (entry.cwd) {
      const guess = path.join(this.#projectsRoot, encodeProjectDirectory(entry.cwd), fileName);
      try {
        await stat(guess);
        return guess;
      } catch {
        // The encoding is lossy, so a miss is expected and only costs one stat.
      }
    }

    let directories: string[] = [];
    try {
      directories = await readdir(this.#projectsRoot);
    } catch {
      return null;
    }
    for (const directory of directories) {
      const candidate = path.join(this.#projectsRoot, directory, fileName);
      try {
        await stat(candidate);
        return candidate;
      } catch {
        continue;
      }
    }
    return null;
  }

  async #readTimeline(
    sessionId: string,
    cached: CachedClaudeSession | undefined,
  ): Promise<{ timeline: TimelineStep[]; signature: string }> {
    const directory = path.join(this.#tasksRoot, sessionId);
    let names: string[] = [];
    try {
      names = (await readdir(directory)).filter((name) => name.endsWith(".json"));
    } catch {
      return { timeline: [], signature: "" };
    }

    const stamps: string[] = [];
    const files: Array<{ name: string; path: string; at: number }> = [];
    for (const name of names.slice(0, MAX_TIMELINE_STEPS)) {
      const filePath = path.join(directory, name);
      try {
        const info = await stat(filePath);
        stamps.push(`${name}:${info.mtimeMs}:${info.size}`);
        files.push({ name, path: filePath, at: info.mtimeMs });
      } catch {
        continue;
      }
    }

    const signature = stamps.sort().join("|");
    if (cached && cached.todoSignature === signature) {
      return { timeline: cached.timeline, signature };
    }

    const contents: Array<{ name: string; content: string; at: number }> = [];
    for (const file of files) {
      try {
        contents.push({ name: file.name, content: await readFile(file.path, "utf8"), at: file.at });
      } catch {
        continue;
      }
    }
    return { timeline: mapTodoFiles(contents), signature };
  }

  async #readWorkflowAgents(
    sessionId: string,
    transcriptPath: string,
    cached: CachedClaudeSession | undefined,
  ): Promise<{ agents: SubagentUse[]; signature: string }> {
    const root = path.join(
      path.dirname(transcriptPath),
      sessionId,
      "subagents",
      "workflows",
    );
    let names: string[] = [];
    try {
      names = await readdir(root);
    } catch {
      return { agents: [], signature: "" };
    }

    const stamps: string[] = [];
    const journals: string[] = [];
    for (const name of names.slice(0, MAX_WORKFLOW_DIRS)) {
      const journal = path.join(root, name, "journal.jsonl");
      try {
        const info = await stat(journal);
        if (info.size > MAX_JOURNAL_BYTES) continue;
        stamps.push(`${name}:${info.mtimeMs}:${info.size}`);
        journals.push(journal);
      } catch {
        continue;
      }
    }

    const signature = stamps.sort().join("|");
    if (cached && cached.workflowSignature === signature) {
      return { agents: cached.workflowAgents, signature };
    }

    const agents: SubagentUse[] = [];
    const seen = new Set<string>();
    for (const journal of journals) {
      let text: string;
      try {
        text = await readFile(journal, "utf8");
      } catch {
        continue;
      }
      for (const agentId of runningWorkflowAgents(text)) {
        if (seen.has(agentId)) continue;
        seen.add(agentId);
        agents.push(workflowSubagent(agentId));
      }
    }
    return { agents, signature };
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
    for (const entry of this.#cache.values()) {
      const mode = entry.session.mode;
      if (mode === "thinking" || mode === "working" || mode === "waiting") {
        return this.#activeIntervalMs;
      }
    }
    return Math.max(this.#activeIntervalMs, IDLE_POLL_INTERVAL_MS);
  }
}
