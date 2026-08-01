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
}

export interface NotchSnapshot {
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
  getSnapshot(): Promise<NotchSnapshot>;
  onSnapshot(listener: (snapshot: NotchSnapshot) => void): () => void;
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

export const EMPTY_SNAPSHOT: NotchSnapshot = {
  connected: false,
  primarySessionId: null,
  mode: "idle",
  phase: "Ready",
  detail: "Waiting for Codex activity",
  elapsedMs: 0,
  attention: null,
  sessions: [],
  artifacts: [],
  rateLimits: [],
  updatedAt: 0,
};
