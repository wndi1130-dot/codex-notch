import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { InstructionController, shouldQueueInstruction } from "../src/main/codex/instruction-controller";
import type { AppServerClient, StartInstructionOptions } from "../src/main/codex/app-server-client";
import type { CodexService, CodexControlTarget } from "../src/main/codex/codex-service";
import type { ModelOption } from "../src/shared/contracts";

function target(overrides: Partial<CodexControlTarget> = {}): CodexControlTarget {
  return {
    sessionId: "019fa6ce-9c15-7193-bc3b-6392929dc91a",
    threadId: "019fa6ce-9c15-7193-bc3b-6392929dc91a",
    rolloutPath: "C:/Users/example/.codex/sessions/rollout.jsonl",
    mode: "idle",
    model: "gpt-5.6-sol",
    effort: "medium",
    updatedAt: 1_000,
    ...overrides,
  };
}

test("queues instructions while a session is active or its rollout is still settling", () => {
  const now = 10_000;
  assert.equal(shouldQueueInstruction(target({ mode: "working", updatedAt: 1_000 }), now), true);
  assert.equal(shouldQueueInstruction(target({ mode: "waiting", updatedAt: 1_000 }), now), true);
  assert.equal(shouldQueueInstruction(target({ mode: "complete", updatedAt: now - 500 }), now), true);
});

test("allows a next turn only after an inactive rollout has settled", () => {
  const now = 10_000;
  assert.equal(shouldQueueInstruction(target({ mode: "idle", updatedAt: now - 2_000 }), now), false);
  assert.equal(shouldQueueInstruction(target({ mode: "error", updatedAt: now - 2_000 }), now), false);
});

test("dispatches a completed session directly to the selected Codex thread", async () => {
  class FakeService extends EventEmitter {
    controlTarget(): CodexControlTarget {
      return target({ mode: "idle", updatedAt: 1_000 });
    }

    setLiveRateLimits(): void {}
  }

  class FakeClient extends EventEmitter {
    readonly calls: StartInstructionOptions[] = [];

    startRateLimitTelemetry(): void {}

    async listModels(): Promise<ModelOption[]> {
      return [{
        id: "gpt-5.6-sol",
        displayName: "GPT-5.6-Sol",
        isDefault: true,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ id: "medium", description: null }],
      }];
    }

    async startInstruction(options: StartInstructionOptions): Promise<void> {
      this.calls.push(options);
    }

    dispose(): void {}
  }

  const service = new FakeService();
  const client = new FakeClient();
  const controller = new InstructionController(
    service as unknown as CodexService,
    client as unknown as AppServerClient,
  );
  const result = await controller.submit({
    sessionId: target().sessionId,
    text: "완료된 작업을 이어서 테스트해줘",
    model: "gpt-5.6-sol",
    effort: "medium",
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(result, {
    accepted: true,
    state: "starting",
    message: "Codex에 지시를 전달하는 중입니다.",
  });
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0]?.threadId, target().threadId);
  assert.equal(client.calls[0]?.text, "완료된 작업을 이어서 테스트해줘");
  controller.dispose();
});

test("resumes the selected thread before starting its next turn", async () => {
  const clientPath = path.resolve(__dirname, "..", "src", "main", "codex", "app-server-client.js");
  const source = await readFile(clientPath, "utf8");
  const resume = source.indexOf('this.#request("thread/resume"');
  const start = source.indexOf('this.#request("turn/start"');
  assert.ok(resume >= 0);
  assert.ok(start > resume);
  assert.match(source.slice(resume, start), /threadId: options\.threadId/);
  assert.match(source.slice(start), /threadId,[\s\S]*input: \[\{ type: "text", text: options\.text \}\]/);
});
