import type {
  AgentVendor as SharedAgentVendor,
  AttentionKind as SharedAttentionKind,
  CodexNotchApi,
  InstructionStatus as SharedInstructionStatus,
  ModelOption as SharedModelOption,
  NotchSnapshot as SharedNotchSnapshot,
  NotchState as SharedNotchState,
  PlanStep as SharedPlanStep,
  SubagentUse as SharedSubagentUse,
  TimelineStep as SharedTimelineStep,
  RateLimitView as SharedRateLimitView,
  SessionProgress as SharedSessionProgress,
  UsageSlice as SharedUsageSlice,
} from "../shared/contracts";

declare global {
  type AgentVendor = SharedAgentVendor;
  type AttentionKind = SharedAttentionKind;
  type InstructionStatus = SharedInstructionStatus;
  type ModelOption = SharedModelOption;
  type NotchSnapshot = SharedNotchSnapshot;
  type NotchState = SharedNotchState;
  type PlanStep = SharedPlanStep;
  type SubagentUse = SharedSubagentUse;
  type TimelineStep = SharedTimelineStep;
  type RateLimitView = SharedRateLimitView;
  type SessionProgress = SharedSessionProgress;
  type UsageSlice = SharedUsageSlice;

  interface Window {
    codexNotch: CodexNotchApi;
  }
}

export {};
