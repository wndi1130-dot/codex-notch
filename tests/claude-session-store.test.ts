import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { attributeUsage } from "../src/main/agent-insight";
import { claudeUsageEntries } from "../src/main/claude/claude-service";
import {
  ClaudeSessionStore,
  encodeProjectDirectory,
  mapTodoFiles,
  runningWorkflowAgents,
} from "../src/main/claude/claude-session-store";
import { parseClaudeTranscript } from "../src/main/claude/claude-transcript";

const sessionId = "3b65144b-2efa-4f62-9520-5749750a2e33";
const baseTime = Date.parse("2026-08-01T04:00:00.000Z");
const fixtureCwd = "C:/work/notch-fixture";

function stamp(offsetMs: number): string {
  return new Date(baseTime + offsetMs).toISOString();
}

function assistant(options: {
  offsetMs?: number;
  messageId?: string;
  content?: unknown[];
  stopReason?: string;
  usage?: Record<string, unknown>;
  model?: string;
  effort?: string;
  sidechain?: boolean;
}): string {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: options.sidechain ?? false,
    type: "assistant",
    uuid: `uuid-${options.offsetMs ?? 0}`,
    timestamp: stamp(options.offsetMs ?? 0),
    effort: options.effort ?? "high",
    cwd: fixtureCwd,
    sessionId,
    version: "2.1.219",
    message: {
      model: options.model ?? "claude-opus-5",
      id: options.messageId ?? "msg_default",
      type: "message",
      role: "assistant",
      content: options.content ?? [],
      stop_reason: options.stopReason ?? "end_turn",
      usage: options.usage,
    },
  });
}

function toolResult(options: {
  offsetMs: number;
  toolUseId: string;
  toolUseResult?: Record<string, unknown>;
  isError?: boolean;
}): string {
  return JSON.stringify({
    parentUuid: `uuid-${options.offsetMs}`,
    isSidechain: false,
    type: "user",
    uuid: `uuid-result-${options.offsetMs}`,
    timestamp: stamp(options.offsetMs),
    cwd: fixtureCwd,
    sessionId,
    message: {
      role: "user",
      content: [
        {
          tool_use_id: options.toolUseId,
          type: "tool_result",
          content: "ok",
          is_error: options.isError ?? false,
        },
      ],
    },
    toolUseResult: options.toolUseResult,
  });
}

function systemRecord(offsetMs: number, subtype: string, extra: Record<string, unknown>): string {
  return JSON.stringify({
    type: "system",
    subtype,
    isSidechain: false,
    uuid: `uuid-system-${offsetMs}`,
    timestamp: stamp(offsetMs),
    sessionId,
    ...extra,
  });
}

function parse(records: string[], now = baseTime + 2_000) {
  return parseClaudeTranscript({
    content: `${records.join("\n")}\n`,
    sessionId,
    cwd: fixtureCwd,
    modifiedAt: baseTime,
    now,
  });
}

const agentDispatch = assistant({
  offsetMs: 0,
  messageId: "msg_dispatch",
  stopReason: "tool_use",
  content: [
    {
      type: "tool_use",
      id: "toolu_agent",
      name: "Agent",
      input: {
        description: "규칙 계층 감사",
        subagent_type: "general-purpose",
        model: "opus",
        prompt: "감사 지시",
      },
    },
  ],
  usage: { input_tokens: 5, output_tokens: 120, cache_read_input_tokens: 500_000 },
});

test("maps an async subagent launch to a running roster entry", () => {
  const parsed = parse([
    agentDispatch,
    toolResult({
      offsetMs: 1_000,
      toolUseId: "toolu_agent",
      toolUseResult: {
        isAsync: true,
        status: "async_launched",
        agentId: "a992309f33e52c245",
        description: "규칙 계층 감사",
        resolvedModel: "claude-opus-5[1m]",
      },
    }),
  ]);

  assert.equal(parsed.subagents.length, 1);
  const agent = parsed.subagents[0];
  assert.equal(agent?.id, "a992309f33e52c245");
  assert.equal(agent?.state, "running");
  // agentType is absent on the launch record and comes from the dispatching tool_use.
  assert.equal(agent?.agentType, "general-purpose");
  assert.equal(agent?.model, "claude-opus-5[1m]");
  assert.equal(agent?.label, "규칙 계층 감사");
  assert.equal(parsed.mode, "thinking");
});

test("folds the completion record into the same subagent and fills the diff", () => {
  const parsed = parse([
    agentDispatch,
    toolResult({
      offsetMs: 1_000,
      toolUseId: "toolu_agent",
      toolUseResult: {
        isAsync: true,
        status: "async_launched",
        agentId: "a992309f33e52c245",
        description: "규칙 계층 감사",
        resolvedModel: "claude-opus-5[1m]",
      },
    }),
    toolResult({
      offsetMs: 5_000,
      toolUseId: "toolu_notify",
      toolUseResult: {
        status: "completed",
        agentId: "a992309f33e52c245",
        agentType: "general-purpose",
        resolvedModel: "claude-opus-5",
        totalDurationMs: 385_345,
        totalTokens: 79_318,
        totalToolUseCount: 4,
        toolStats: {
          readCount: 3,
          searchCount: 0,
          bashCount: 4,
          editFileCount: 2,
          linesAdded: 12,
          linesRemoved: 3,
          otherToolCount: 0,
        },
      },
    }),
  ]);

  assert.equal(parsed.subagents.length, 1);
  const agent = parsed.subagents[0];
  assert.equal(agent?.state, "completed");
  assert.equal(agent?.durationMs, 385_345);
  assert.equal(agent?.totalTokens, 79_318);
  assert.equal(agent?.toolUseCount, 4);
  assert.equal(parsed.diff.added, 12);
  assert.equal(parsed.diff.removed, 3);
});

test("counts edit hunks and records written files as artifacts", () => {
  const parsed = parse([
    assistant({
      offsetMs: 0,
      messageId: "msg_edit",
      stopReason: "tool_use",
      content: [
        {
          type: "tool_use",
          id: "toolu_edit",
          name: "Edit",
          input: { file_path: "C:/work/notch-fixture/src/app.ts" },
        },
      ],
    }),
    toolResult({
      offsetMs: 1_000,
      toolUseId: "toolu_edit",
      toolUseResult: {
        filePath: "C:/work/notch-fixture/src/app.ts",
        structuredPatch: [
          {
            oldStart: 16,
            oldLines: 3,
            newStart: 16,
            newLines: 4,
            lines: [" keep", "-gone", "+fresh", "+extra"],
          },
        ],
      },
    }),
  ]);

  assert.equal(parsed.diff.added, 2);
  assert.equal(parsed.diff.removed, 1);
  assert.equal(parsed.diff.files, 1);
  assert.equal(parsed.artifacts.length, 1);
  assert.equal(parsed.artifacts[0]?.name, "app.ts");
  assert.equal(parsed.artifacts[0]?.source, "changed");
});

test("derives working, complete, idle, and error modes", () => {
  const working = parse([
    assistant({
      offsetMs: 0,
      stopReason: "tool_use",
      content: [{ type: "text", text: "설정 파일부터 확인한다. 그 다음 테스트를 돌린다." },
        { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "C:/work/a.ts" } }],
    }),
  ]);
  assert.equal(working.mode, "working");
  assert.equal(working.phase, "파일 읽는 중");
  // The detail line reports the tool's target, never the assistant's sentence:
  // relaying prose turned the notch into a commentary on the model's thinking.
  assert.equal(working.detail, "C:/work/a.ts");
  assert.doesNotMatch(working.detail, /확인한다|돌린다/);

  const complete = parse([
    assistant({ offsetMs: 0, stopReason: "end_turn", content: [{ type: "text", text: "완료" }] }),
  ]);
  assert.equal(complete.mode, "complete");

  const held = parse(
    [assistant({ offsetMs: 0, stopReason: "end_turn", content: [{ type: "text", text: "완료" }] })],
    baseTime + 20_000,
  );
  assert.equal(held.mode, "idle");

  const failed = parse([
    assistant({ offsetMs: 0, stopReason: "tool_use" }),
    systemRecord(1_000, "api_error", { error: { status: 529, message: "Overloaded" } }),
  ]);
  assert.equal(failed.mode, "error");
  assert.equal(failed.detail, "API 오류 529");
});

test("counts output tokens once per message and never sums cache reads", () => {
  const parsed = parse([
    // One assistant turn is written as several records that repeat the same usage.
    assistant({
      offsetMs: 0,
      messageId: "msg_a",
      stopReason: "tool_use",
      content: [{ type: "thinking" }],
      usage: { input_tokens: 4, output_tokens: 300, cache_read_input_tokens: 500_000 },
    }),
    assistant({
      offsetMs: 500,
      messageId: "msg_a",
      stopReason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_x", name: "Bash", input: {} }],
      usage: { input_tokens: 4, output_tokens: 300, cache_read_input_tokens: 500_000 },
    }),
    assistant({
      offsetMs: 1_000,
      messageId: "msg_b",
      stopReason: "end_turn",
      content: [{ type: "text", text: "끝" }],
      usage: {
        input_tokens: 7,
        output_tokens: 100,
        cache_read_input_tokens: 520_000,
        cache_creation_input_tokens: 2_000,
      },
    }),
  ]);

  assert.equal(parsed.tokensUsed, 407);
  assert.ok(parsed.contextUsed !== null);
  assert.equal(Math.round((parsed.contextUsed ?? 0) * 1_000_000), 522_007);
});

test("resets context occupancy at a compact boundary and ignores sidechain records", () => {
  const compacted = parse([
    assistant({
      offsetMs: 0,
      messageId: "msg_a",
      usage: { input_tokens: 4, output_tokens: 50, cache_read_input_tokens: 900_000 },
    }),
    systemRecord(1_000, "compact_boundary", {
      compactMetadata: { trigger: "auto", preTokens: 900_000 },
    }),
  ]);
  assert.equal(compacted.contextUsed, null);

  const withSidechain = parse([
    assistant({
      offsetMs: 0,
      messageId: "msg_a",
      usage: { input_tokens: 4, output_tokens: 50, cache_read_input_tokens: 1_000 },
    }),
    assistant({
      offsetMs: 1_000,
      messageId: "msg_side",
      sidechain: true,
      usage: { input_tokens: 4, output_tokens: 9_000, cache_read_input_tokens: 1_000 },
    }),
  ]);
  assert.equal(withSidechain.tokensUsed, 54);
});

test("flags a tool_use turn that stayed quiet and clears it once the result lands", () => {
  const pending = [
    assistant({
      offsetMs: 0,
      messageId: "msg_tool",
      stopReason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_bash", name: "Bash", input: {} }],
      usage: { input_tokens: 4, output_tokens: 40, cache_read_input_tokens: 1_000 },
    }),
  ];

  assert.equal(parse(pending, baseTime + 60_000).stalledSince, null);
  assert.equal(parse(pending, baseTime + 6 * 60_000).stalledSince, baseTime);

  const answered = parse(
    [...pending, toolResult({ offsetMs: 1_000, toolUseId: "toolu_bash" })],
    baseTime + 6 * 60_000,
  );
  assert.equal(answered.stalledSince, null);
});

test("splits recent spend between the thread and its finished subagents", () => {
  const session = parse([
    agentDispatch,
    toolResult({
      offsetMs: 5_000,
      toolUseId: "toolu_agent",
      toolUseResult: {
        status: "completed",
        agentId: "a992309f33e52c245",
        agentType: "general-purpose",
        totalDurationMs: 385_345,
        totalTokens: 79_318,
        totalToolUseCount: 4,
      },
    }),
    toolResult({
      offsetMs: 6_000,
      toolUseId: "toolu_running",
      toolUseResult: {
        isAsync: true,
        status: "async_launched",
        agentId: "b81103ff21ca9d117",
        agentType: "Explore",
        // A running subagent has no total yet, so it must not appear at all.
        totalTokens: null,
      },
    }),
  ]);

  const entries = claudeUsageEntries([session], baseTime + 60_000);
  assert.deepEqual(entries, [
    { label: "본작업", tokens: 125 },
    { label: "general-purpose", tokens: 79_318 },
  ]);

  const slices = attributeUsage(entries, 6);
  assert.deepEqual(
    slices.map((slice) => slice.label),
    ["general-purpose", "본작업"],
  );
  assert.ok(Math.abs(slices.reduce((sum, slice) => sum + slice.share, 0) - 1) < 1e-9);

  // A session that has not been touched for a day no longer describes this window.
  assert.deepEqual(claudeUsageEntries([session], baseTime + 25 * 60 * 60_000), []);
});

test("maps todo files to timeline steps in numeric order", () => {
  const timeline = mapTodoFiles([
    {
      name: "10.json",
      at: 30,
      content: JSON.stringify({ id: "10", subject: "배포", status: "pending" }),
    },
    {
      name: "2.json",
      at: 20,
      content: JSON.stringify({ id: "2", subject: "구현", status: "in_progress" }),
    },
    {
      name: "1.json",
      at: 10,
      content: JSON.stringify({ id: "1", subject: "조사", status: "completed" }),
    },
    { name: "3.json", at: 40, content: "not-json" },
  ]);

  assert.deepEqual(
    timeline.map((step) => [step.label, step.status, step.at]),
    [
      ["조사", "completed", 10],
      ["구현", "inProgress", 20],
      ["배포", "pending", 30],
    ],
  );
});

test("reports workflow agents that started without a result", () => {
  const journal = [
    JSON.stringify({ type: "started", key: "v2:aaa", agentId: "agent-one" }),
    JSON.stringify({ type: "started", key: "v2:bbb", agentId: "agent-two" }),
    JSON.stringify({ type: "result", key: "v2:aaa", agentId: "agent-one", result: {} }),
  ].join("\n");

  assert.deepEqual(runningWorkflowAgents(journal), ["agent-two"]);
});

interface Fixture {
  home: string;
  claudeHome: string;
  projectDir: string;
  transcript: string;
}

async function createFixture(): Promise<Fixture> {
  const home = await mkdtemp(path.join(os.tmpdir(), "claude-notch-"));
  const claudeHome = path.join(home, ".claude");
  const projectDir = path.join(claudeHome, "projects", encodeProjectDirectory(fixtureCwd));
  await mkdir(projectDir, { recursive: true });
  await mkdir(path.join(claudeHome, "sessions"), { recursive: true });
  return { home, claudeHome, projectDir, transcript: path.join(projectDir, `${sessionId}.jsonl`) };
}

async function writeRegistry(fixture: Fixture, pid: number, id = sessionId): Promise<void> {
  await writeFile(
    path.join(fixture.claudeHome, "sessions", `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId: id,
      cwd: fixtureCwd,
      startedAt: baseTime,
      version: "2.1.219",
      kind: "interactive",
      entrypoint: "claude-desktop",
      name: "claude-99",
      nameSource: "derived",
    }),
    "utf8",
  );
}

test("keeps only sessions whose pid is alive and attaches the todo timeline", async () => {
  const fixture = await createFixture();
  try {
    await writeRegistry(fixture, 4_242);
    await writeRegistry(fixture, 9_999, "dead-session-id");
    await writeFile(
      fixture.transcript,
      `${assistant({
        offsetMs: 0,
        messageId: "msg_a",
        stopReason: "tool_use",
        content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }],
        usage: { input_tokens: 4, output_tokens: 40, cache_read_input_tokens: 1_000 },
      })}\n`,
      "utf8",
    );
    const tasks = path.join(fixture.claudeHome, "tasks", sessionId);
    await mkdir(tasks, { recursive: true });
    await writeFile(
      path.join(tasks, "1.json"),
      JSON.stringify({ id: "1", subject: "조사", status: "in_progress" }),
      "utf8",
    );

    const store = new ClaudeSessionStore({
      home: fixture.claudeHome,
      isProcessAlive: (pid) => pid === 4_242,
    });
    await store.poll();

    const sessions = store.sessions();
    assert.equal(store.liveRegistryCount, 1);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.threadId, sessionId);
    assert.equal(sessions[0]?.mode, "working");
    assert.equal(sessions[0]?.phase, "명령 실행 중");
    assert.equal(sessions[0]?.startedAt, baseTime);
    assert.deepEqual(
      sessions[0]?.timeline.map((step) => [step.label, step.status]),
      [["조사", "inProgress"]],
    );
    assert.deepEqual(
      sessions[0]?.plan.map((step) => step.status),
      ["inProgress"],
    );
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test("exposes registry liveness independently from parsed session visibility", async () => {
  const fixture = await createFixture();
  try {
    await writeRegistry(fixture, 4_242);
    const alive = new Set([4_242]);
    const store = new ClaudeSessionStore({
      home: fixture.claudeHome,
      isProcessAlive: (pid) => alive.has(pid),
    });

    await store.poll();
    assert.equal(store.liveRegistryCount, 1);

    alive.clear();
    await store.poll();
    assert.equal(store.liveRegistryCount, 0);
    assert.equal(store.sessions().length, 0);
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});

test("parses only appended bytes on the next poll", async () => {
  const fixture = await createFixture();
  try {
    await writeRegistry(fixture, 4_242);
    const titled = (title: string): string =>
      JSON.stringify({ type: "ai-title", aiTitle: title, sessionId });
    const first = `${titled("제목일")}\n${assistant({
      offsetMs: 0,
      messageId: "msg_a",
      stopReason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }],
      usage: { input_tokens: 4, output_tokens: 40, cache_read_input_tokens: 1_000 },
    })}\n`;
    // Same byte length, different content: a full re-read would pick the new title up.
    const rewritten = first.replace("제목일", "제목이");
    assert.equal(Buffer.byteLength(first, "utf8"), Buffer.byteLength(rewritten, "utf8"));

    await writeFile(fixture.transcript, first, "utf8");
    const store = new ClaudeSessionStore({
      home: fixture.claudeHome,
      isProcessAlive: () => true,
    });
    await store.poll();
    assert.equal(store.sessions()[0]?.title, "제목일");
    assert.equal(store.sessions()[0]?.tokensUsed, 44);

    const appended = `${assistant({
      offsetMs: 2_000,
      messageId: "msg_b",
      stopReason: "tool_use",
      content: [
        { type: "text", text: "정리했다." },
        { type: "tool_use", id: "toolu_2", name: "Grep", input: {} },
      ],
      usage: { input_tokens: 6, output_tokens: 10, cache_read_input_tokens: 2_000 },
    })}\n`;
    await writeFile(fixture.transcript, `${rewritten}${appended}`, "utf8");
    await store.poll();

    const session = store.sessions()[0];
    // The rewritten prefix was never re-read, and the appended turn was folded in once.
    assert.equal(session?.title, "제목일");
    assert.equal(session?.tokensUsed, 56);
    assert.equal(session?.detail, "코드 검색 중");
    assert.doesNotMatch(session?.detail ?? "", /정리했다/);
  } finally {
    await rm(fixture.home, { recursive: true, force: true });
  }
});
