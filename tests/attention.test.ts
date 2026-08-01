import assert from "node:assert/strict";
import test from "node:test";
import { classifyAttentionRequest } from "../src/main/codex/attention";

const base = {
  callId: "call-1",
  threadId: "019fa6ce-9c15-7193-bc3b-6392929dc91a",
  createdAt: 1_700_000_000_000,
};

test("classifies an escalated command separately from ordinary tool work", () => {
  const request = classifyAttentionRequest({
    ...base,
    name: "exec",
    input: 'await tools.exec_command({sandbox_permissions: "require_escalated", justification: "Install locally"})',
  });

  assert.equal(request?.kind, "commandApproval");
  assert.equal(request?.label, "명령 승인 필요");
  assert.equal(request?.detail, "Install locally");
  assert.equal(
    classifyAttentionRequest({ ...base, name: "exec", input: "await tools.exec_command({cmd: 'git status'})" }),
    null,
  );
});

test("keeps question, choice, permission, and connector signals distinct", () => {
  assert.equal(
    classifyAttentionRequest({ ...base, name: "request_user_input", input: '{"questions":[{"question":"Name?"}]}' })
      ?.kind,
    "question",
  );
  assert.equal(
    classifyAttentionRequest({ ...base, name: "request_user_input", input: '{"questions":[{"question":"Name?"}]}' })
      ?.label,
    "질문 응답 필요",
  );
  assert.equal(
    classifyAttentionRequest({
      ...base,
      name: "request_user_input",
      input: '{"questions":[{"question":"Pick","options":[{"label":"A"}]}]}',
    })?.kind,
    "choice",
  );
  assert.equal(
    classifyAttentionRequest({ ...base, name: "request_permissions", input: "{}" })?.kind,
    "permission",
  );
  assert.equal(
    classifyAttentionRequest({ ...base, name: "mcpServer/elicitation/request", input: "{}" })?.kind,
    "connector",
  );
});
