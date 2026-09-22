import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { InstructionController, shouldQueueInstruction } from "../src/main/codex/instruction-controller";
import type { AppServerClient, StartInstructionOptions } from "../src/main/codex/app-server-client";
import type { CodexService, CodexControlTarget } from "../src/main/codex/codex-service";
import type { CachedRateLimits, RateLimitCacheStore } from "../src/main/codex/rate-limit-cache";
import type { InstructionStatus, ModelOption } from "../src/shared/contracts";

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

function rateCache(cached: CachedRateLimits | null = null): RateLimitCacheStore {
  return { load: () => cached, save: () => {} };
}

function models(): ModelOption[] {
  return [{
    id: "gpt-5.6-sol",
    displayName: "GPT-5.6-Sol",
    isDefault: true,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [{ id: "medium", description: null }],
  }];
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
      return models();
    }

    suspend(): boolean { return true; }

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
    rateCache(),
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

test("suspends the Notch-owned App Server after an idle model/control request", async () => {
  class IdleClient extends EventEmitter {
    telemetry = 0;
    suspends = 0;
    startRateLimitTelemetry(): void { this.telemetry += 1; }
    async listModels(): Promise<ModelOption[]> { return models(); }
    suspend(): boolean { this.suspends += 1; return true; }
    dispose(): void {}
  }

  const client = new IdleClient();
  const controller = new InstructionController(
    new EventEmitter() as unknown as CodexService,
    client as unknown as AppServerClient,
    rateCache(),
    { idleSuspendMs: 20 },
  );

  await controller.models();
  assert.equal(client.telemetry, 1);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(client.suspends, 1);
  controller.dispose();
});

test("keeps the backend while a Notch-started turn is running and suspends after completion", async () => {
  class TurnClient extends EventEmitter {
    suspends = 0;
    startRateLimitTelemetry(): void {}
    async listModels(): Promise<ModelOption[]> { return models(); }
    suspend(): boolean { this.suspends += 1; return true; }
    dispose(): void {}
  }

  const client = new TurnClient();
  const controller = new InstructionController(
    new EventEmitter() as unknown as CodexService,
    client as unknown as AppServerClient,
    rateCache(),
    { idleSuspendMs: 20 },
  );

  await controller.models();
  client.emit("turn-status", {
    threadId: "thread-1",
    state: "running",
    message: "running",
    model: "gpt-5.6-sol",
    effort: "medium",
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(client.suspends, 0);

  client.emit("turn-status", {
    threadId: "thread-1",
    state: "completed",
    message: "done",
    model: "gpt-5.6-sol",
    effort: "medium",
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(client.suspends, 1);
  controller.dispose();
});

test("starts rate-limit telemetry only once a model list is requested", async () => {
  class TelemetryClient extends EventEmitter {
    readonly telemetry: number[] = [];

    startRateLimitTelemetry(intervalMs: number): void {
      this.telemetry.push(intervalMs);
    }

    async listModels(): Promise<ModelOption[]> {
      return models();
    }

    dispose(): void {}
  }

  const now = Date.now();
  const client = new TelemetryClient();
  const controller = new InstructionController(
    new EventEmitter() as unknown as CodexService,
    client as unknown as AppServerClient,
    rateCache({
      accountKey: "account",
      observedAt: now,
      rateLimits: [{
        id: "codex:weekly",
        label: "Codex · weekly",
        usedPercent: 20,
        remainingPercent: 80,
        resetsAt: now + 60 * 60_000,
        windowMinutes: 10_080,
      }],
    }),
  );

  assert.equal(client.telemetry.length, 0);
  await controller.models();
  // The first poll is never skipped: the disk cache only holds the weekly bucket
  // and the rollout fallback has no session window, so skipping it would leave
  // the session gauge blank for a whole interval after start-up.
  assert.deepEqual(client.telemetry, [300_000]);
  await controller.models(true);
  assert.equal(client.telemetry.length, 1);
  controller.dispose();
});

test("reports app server transport failures once on the instruction status stream", () => {
  class FakeClient extends EventEmitter {
    startRateLimitTelemetry(): void {}

    dispose(): void {}
  }

  class UsageService extends EventEmitter {
    readonly usageErrors: string[] = [];

    setUsageError(reason: string): void {
      this.usageErrors.push(reason);
    }
  }

  const client = new FakeClient();
  const service = new UsageService();
  const controller = new InstructionController(
    service as unknown as CodexService,
    client as unknown as AppServerClient,
    rateCache(),
  );
  const statuses: InstructionStatus[] = [];
  controller.on("status", (status: InstructionStatus) => statuses.push(status));

  client.emit("turn-status", {
    threadId: target().threadId,
    state: "running",
    message: "지시를 Codex에 전달했습니다.",
    model: "gpt-5.6-sol",
    effort: "medium",
  });
  const failure = new Error("Codex App Server가 종료되었습니다. (1)");
  client.emit("transport-error", failure);
  client.emit("transport-error", failure);

  assert.equal(statuses.length, 2);
  assert.equal(statuses[1]?.threadId, target().threadId);
  assert.equal(statuses[1]?.state, "error");
  assert.match(statuses[1]?.message ?? "", /Codex App Server 연결이 끊겼습니다/);
  // An idle disconnect must also stop the gauge from claiming a live value.
  assert.equal(service.usageErrors.length, 2);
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
