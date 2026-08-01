import type {
  AttentionKind as SharedAttentionKind,
  CodexNotchApi,
  InstructionStatus as SharedInstructionStatus,
  ModelOption as SharedModelOption,
  NotchSnapshot as SharedNotchSnapshot,
  PlanStep as SharedPlanStep,
  RateLimitView as SharedRateLimitView,
  SessionProgress as SharedSessionProgress,
} from "../shared/contracts";

declare global {
  type AttentionKind = SharedAttentionKind;
  type InstructionStatus = SharedInstructionStatus;
  type ModelOption = SharedModelOption;
  type NotchSnapshot = SharedNotchSnapshot;
  type PlanStep = SharedPlanStep;
  type RateLimitView = SharedRateLimitView;
  type SessionProgress = SharedSessionProgress;

  interface Window {
    codexNotch: CodexNotchApi;
  }
}

export {};
