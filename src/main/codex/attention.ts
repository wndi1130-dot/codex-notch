import type { AttentionKind, AttentionRequest } from "../../shared/contracts";

const ATTENTION_LABELS: Record<Exclude<AttentionKind, "none">, string> = {
  question: "질문 응답 필요",
  choice: "선택 필요",
  commandApproval: "명령 승인 필요",
  fileApproval: "파일 변경 승인 필요",
  permission: "권한 승인 필요",
  connector: "앱 연결 확인 필요",
  confirmation: "확인 필요",
};

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase().replaceAll("-", "_");
}

function compactDetail(input: string): string | null {
  const normalized = input.replace(/\s+/g, " ").trim();
  if (!normalized) return null;

  const justification = normalized.match(/justification\s*:\s*["'`]([^"'`]{1,180})["'`]/i)?.[1];
  if (justification) return justification;

  const question = normalized.match(/question\s*:\s*["'`]([^"'`]{1,180})["'`]/i)?.[1];
  if (question) return question;

  return null;
}

export function classifyAttentionRequest(options: {
  callId: string;
  threadId: string;
  name: string;
  input: string;
  createdAt: number;
}): AttentionRequest | null {
  const { callId, threadId, name, input, createdAt } = options;
  const tool = normalizeToolName(name);
  const source = input.toLowerCase();
  let kind: Exclude<AttentionKind, "none"> | null = null;

  if (tool.includes("request_user_input")) {
    kind = /["']?options["']?\s*[:=]/i.test(input) ? "choice" : "question";
  } else if (tool.includes("request_permissions") || tool.includes("permissions/requestapproval")) {
    kind = "permission";
  } else if (tool.includes("request_confirmation") || tool.includes("confirmation")) {
    kind = "confirmation";
  } else if (tool.includes("elicitation") || (tool.includes("mcp") && tool.includes("request"))) {
    kind = "connector";
  } else if (tool.includes("apply_patch") && source.includes("require_escalated")) {
    kind = "fileApproval";
  } else if (
    source.includes('sandbox_permissions: "require_escalated"') ||
    source.includes("sandbox_permissions: 'require_escalated'") ||
    source.includes('"sandbox_permissions":"require_escalated"') ||
    source.includes('"sandbox_permissions": "require_escalated"')
  ) {
    kind = "commandApproval";
  }

  if (!kind) return null;
  return {
    id: callId,
    threadId,
    kind,
    label: ATTENTION_LABELS[kind],
    detail: compactDetail(input),
    createdAt,
  };
}

export const ATTENTION_PRIORITY: Record<AttentionKind, number> = {
  none: 0,
  question: 50,
  choice: 55,
  confirmation: 60,
  connector: 70,
  fileApproval: 80,
  commandApproval: 85,
  permission: 90,
};
