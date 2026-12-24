/** Which agent a session belongs to. The notch aggregates one snapshot per vendor. */
export type AgentVendor = "codex" | "claude";

export type NotchMode = "idle" | "thinking" | "working" | "waiting" | "complete" | "error";
export type SessionOrigin = "desktop" | "external" | "subagent" | "unknown";
export type SessionAccess = "direct" | "parent" | "localOnly";

export type AttentionKind =
  | "none"
  | "question"
  | "choice"
  | "commandApproval"
  | "fileApproval"
  | "permission"
  | "connector"
  | "confirmation";

export interface PlanStep {
  label: string;
  status: "pending" | "inProgress" | "completed";
}

export interface DiffSummary {
  added: number;
  removed: number;
  files: number;
}

export interface ArtifactView {
  path: string;
  name: string;
  relativePath: string;
  source: "declared" | "created" | "changed";
  updatedAt: number;
  size: number | null;
  exists: boolean;
}

export interface ArtifactActionResult {
  ok: boolean;
  message: string;
}

export interface RateLimitView {
  id: string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt: number | null;
  windowMinutes: number | null;
  /**
   * Epoch at which the observed burn rate would empty this bucket, or null when
   * there is not enough history to say. Knowing 3% is left matters far less than
   * knowing whether that is two hours or two days.
   */
  exhaustsAt?: number | null;
  /** The backend reports this bucket's limit as reached, whatever the percentage says. */
  reached?: boolean;
}

/**
 * Where the rate numbers come from. `checking` and `unavailable` both mean no
 * number, and the gauge must not look the same for "not yet known" and "cannot
 * be known".
 */
export interface UsageStatus {
  state: "live" | "cached" | "checking" | "unavailable";
  reason: string | null;
}

export interface AttentionRequest {
  id: string;
  threadId: string;
  kind: AttentionKind;
  label: string;
  detail: string | null;
  createdAt: number;
  openThreadId?: string | null;
}

/**
 * One dispatched subagent. Codex leaves subtasks as their own sessions, so this
 * stays empty there; Claude records type, model, tokens and tool counts on the
 * Agent tool result, which is what the roster panel reads.
 */
export interface SubagentUse {
  id: string;
  label: string;
  agentType: string;
  model: string | null;
  state: "running" | "completed" | "failed";
  startedAt: number | null;
  durationMs: number | null;
  totalTokens: number | null;
  toolUseCount: number | null;
}

/**
 * Where the tokens went. Both agents can attribute their spend — Claude by
 * subagent type, Codex by subtask — which is what turns "the weekly limit is
 * nearly gone" into something the user can act on.
 */
export interface UsageSlice {
  id: string;
  label: string;
  tokens: number;
  /** Fraction of the measured window, 0..1. */
  share: number;
}

/** A step the agent has passed through, in the order it happened. */
export interface TimelineStep {
  id: string;
  label: string;
  status: "pending" | "inProgress" | "completed";
  at: number | null;
}

export interface SessionProgress {
  threadId: string;
  title: string;
  cwdLabel: string;
  mode: NotchMode;
  phase: string;
  detail: string;
  model: string | null;
  effort: string | null;
  startedAt: number | null;
  updatedAt: number;
  completedAt: number | null;
  plan: PlanStep[];
  diff: DiffSummary;
  artifacts: ArtifactView[];
  attention: AttentionRequest | null;
  origin: SessionOrigin;
  parentThreadId: string | null;
  access: SessionAccess;
  openThreadId: string | null;
  subagents: SubagentUse[];
  timeline: TimelineStep[];
  /** Fraction of the model's context window already occupied, when it is knowable. */
  contextUsed: number | null;
  tokensUsed: number | null;
  /**
   * Epoch of the last record when the session appears stuck mid-tool — the last
   * thing written was a tool call and nothing has followed it for a while. This
   * is an inference, not a reported state, so the UI must phrase it as silence
   * observed rather than claim the agent is waiting for approval.
   */
  stalledSince: number | null;
}

export interface NotchSnapshot {
  vendor: AgentVendor;
  /** False when the agent is not installed or has never been seen on this machine. */
  present: boolean;
  connected: boolean;
  primarySessionId: string | null;
  mode: NotchMode;
  phase: string;
  detail: string;
  elapsedMs: number;
  attention: AttentionRequest | null;
  sessions: SessionProgress[];
  artifacts: ArtifactView[];
  rateLimits: RateLimitView[];
  /** Codex only: whether `rateLimits` is a fresh read, a last known value, or absent. */
  usageStatus?: UsageStatus;
  /** Token attribution over a recent window, largest first. */
  usage: UsageSlice[];
  updatedAt: number;
}

/**
 * What the window draws. `focused` is null while the hub is showing both agents
 * side by side; clicking a logo focuses that vendor and swaps the whole skin.
 */
export interface NotchState {
  agents: NotchSnapshot[];
  focused: AgentVendor | null;
  updatedAt: number;
}

export interface ReasoningEffortOption {
  id: string;
  description: string | null;
}

export interface ModelOption {
  id: string;
  displayName: string;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: ReasoningEffortOption[];
}

export interface InstructionRequest {
  sessionId: string;
  text: string;
  model: string;
  effort: string;
}

export type InstructionState =
  | "idle"
  | "queued"
  | "starting"
  | "running"
  | "completed"
  | "blocked"
  | "error";

export interface InstructionResult {
  accepted: boolean;
  state: InstructionState;
  message: string;
}

export interface NotchViewState {
  folded: boolean;
  expanded: boolean;
}

export interface InstructionStatus {
  threadId: string | null;
  state: InstructionState;
  message: string;
  model: string | null;
  effort: string | null;
  updatedAt: number;
}

export interface CodexNotchApi {
  getState(): Promise<NotchState>;
  onState(listener: (state: NotchState) => void): () => void;
  focusAgent(vendor: AgentVendor | null): Promise<void>;
  getModels(force?: boolean): Promise<ModelOption[]>;
  sendInstruction(request: InstructionRequest): Promise<InstructionResult>;
  onInstructionStatus(listener: (status: InstructionStatus) => void): () => void;
  toggleExpanded(expanded: boolean): Promise<void>;
  toggleFolded(folded: boolean): Promise<void>;
  onViewState(listener: (state: NotchViewState) => void): () => void;
  openThread(threadId: string): Promise<void>;
  openArtifact(path: string): Promise<ArtifactActionResult>;
  revealArtifact(path: string): Promise<ArtifactActionResult>;
  quit(): Promise<void>;
}

export const EMPTY_DIFF: DiffSummary = { added: 0, removed: 0, files: 0 };

export function emptySnapshot(vendor: AgentVendor): NotchSnapshot {
  return {
    vendor,
    present: false,
    connected: false,
    primarySessionId: null,
    mode: "idle",
    phase: "Ready",
    detail: "Waiting for agent activity",
    elapsedMs: 0,
    attention: null,
    sessions: [],
    artifacts: [],
    rateLimits: [],
    usage: [],
    updatedAt: 0,
  };
}

export const EMPTY_STATE: NotchState = { agents: [], focused: null, updatedAt: 0 };
