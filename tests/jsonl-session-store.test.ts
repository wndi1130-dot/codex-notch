import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  JsonlSessionStore,
  hydrateSessionArtifacts,
  parseSessionJsonl,
} from "../src/main/codex/jsonl-session-store";

const threadId = "019fa6ce-9c15-7193-bc3b-6392929dc91a";
const baseTime = Date.parse("2026-07-28T04:00:00.000Z");

function line(type: string, payload: Record<string, unknown>, offsetMs = 0): string {
  return JSON.stringify({
    timestamp: new Date(baseTime + offsetMs).toISOString(),
    type,
    payload,
  });
}

function parse(records: string[], now = baseTime + 7_000) {
  return parseSessionJsonl({
    content: records.join("\n"),
    filePath: `C:/Users/example/.codex/sessions/2026/07/28/rollout-${threadId}.jsonl`,
    modifiedAt: baseTime,
    now,
  });
}

test("derives thinking state, model metadata, and remaining rate limit", () => {
  const parsed = parse([
    "not-json",
    line("session_meta", { type: "session_meta", id: threadId, cwd: "C:/work/codex-notch" }),
    line("turn_context", { type: "turn_context", model: "gpt-5.6-sol", effort: "high" }),
    line("event_msg", { type: "task_started", turn_id: "turn-1", started_at: baseTime / 1_000 }, 1_000),
    line("event_msg", { type: "agent_reasoning", text: "Inspecting the local event stream" }, 2_000),
    line(
      "event_msg",
      {
        type: "token_count",
        info: {},
        rate_limits: {
          limit_id: "codex",
          limit_name: "Codex",
          primary: { used_percent: 82, window_minutes: 300, resets_at: baseTime / 1_000 + 3_600 },
          secondary: { used_percent: 35, window_minutes: 10_080, resets_at: baseTime / 1_000 + 86_400 },
        },
      },
      3_000,
    ),
  ]);

  assert.equal(parsed.session.threadId, threadId);
  assert.equal(parsed.session.title, "codex-notch");
  assert.equal(parsed.session.mode, "thinking");
  // Reasoning is judgement, so it never reaches the detail line.
  assert.notEqual(parsed.session.detail, "Inspecting the local event stream");
  assert.equal(parsed.session.model, "gpt-5.6-sol");
  assert.equal(parsed.session.effort, "high");
  assert.deepEqual(
    parsed.rateLimits.map((rate) => Math.round(rate.remainingPercent)),
    [18, 65],
  );
  assert.deepEqual(
    parsed.rateLimits.map((rate) => rate.label),
    ["Codex · session", "Codex · weekly"],
  );
  // The record's own time, not the time it was parsed: stamping "now" made old
  // rollouts look like fresh readings.
  assert.equal(parsed.rateLimitsAt, baseTime + 3_000);
});

test("uses the latest turn model and classifies a seven-day primary bucket as weekly", () => {
  const parsed = parse([
    line("turn_context", { type: "turn_context", model: "gpt-5.5", effort: "medium" }),
    line("turn_context", { type: "turn_context", model: "gpt-5.6-sol", effort: "max" }, 1_000),
    line(
      "event_msg",
      {
        type: "token_count",
        rate_limits: {
          limit_id: "codex_bengalfox",
          limit_name: "GPT-5.3-Codex-Spark",
          primary: {
            used_percent: 12.5,
            window_minutes: 10_080,
            resets_at: baseTime / 1_000 + 86_400,
          },
          secondary: null,
        },
      },
      2_000,
    ),
  ]);

  assert.equal(parsed.session.model, "gpt-5.6-sol");
  assert.equal(parsed.session.effort, "max");
  assert.equal(parsed.rateLimits.length, 1);
  assert.equal(parsed.rateLimits[0]?.label, "GPT-5.3-Codex-Spark · weekly");
  assert.equal(parsed.rateLimits[0]?.windowMinutes, 10_080);
  assert.equal(parsed.rateLimits[0]?.remainingPercent, 87.5);
});

test("shows an escalated command as waiting and clears it after output", () => {
  const pending = [
    line("session_meta", { type: "session_meta", id: threadId, cwd: "C:/work/project" }),
    line("event_msg", { type: "task_started", started_at: baseTime / 1_000 }, 1_000),
    line(
      "response_item",
      {
        type: "custom_tool_call",
        name: "exec",
        call_id: "approval-1",
        input:
          'await tools.exec_command({sandbox_permissions: "require_escalated", justification: "Download build dependencies"})',
      },
      2_000,
    ),
  ];
  const waiting = parse(pending);
  assert.equal(waiting.session.mode, "waiting");
  assert.equal(waiting.session.attention?.kind, "commandApproval");

  const resumed = parse([
    ...pending,
    line("response_item", { type: "custom_tool_call_output", call_id: "approval-1", output: "approved" }, 3_000),
  ]);
  assert.equal(resumed.session.attention, null);
  assert.equal(resumed.session.mode, "working");
});

test("extracts plan progress and patch statistics without retaining patch text", () => {
  const parsed = parse([
    line("session_meta", { type: "session_meta", id: threadId, cwd: "C:/work/project" }),
    line(
      "response_item",
      {
        type: "custom_tool_call",
        name: "update_plan",
        call_id: "plan-1",
        input: JSON.stringify({
          plan: [
            { step: "Inspect", status: "completed" },
            { step: "Build", status: "in_progress" },
          ],
        }),
      },
      1_000,
    ),
    line(
      "response_item",
      {
        type: "custom_tool_call",
        name: "apply_patch",
        call_id: "patch-1",
        input: "*** Begin Patch\n*** Add File: src/a.ts\n+one\n+two\n*** Update File: src/b.ts\n-old\n+new\n*** End Patch",
      },
      2_000,
    ),
  ]);

  assert.deepEqual(parsed.session.plan, [
    { label: "Inspect", status: "completed" },
    { label: "Build", status: "inProgress" },
  ]);
  assert.deepEqual(parsed.session.diff, { added: 3, removed: 1, files: 2 });
  assert.equal(parsed.session.detail.includes("one"), false);
  assert.deepEqual(parsed.session.timeline, [
    { id: "plan-0", label: "Inspect", status: "completed", at: null },
    { id: "plan-1", label: "Build", status: "inProgress", at: null },
  ]);
  assert.deepEqual(parsed.session.subagents, []);
  assert.equal(parsed.session.contextUsed, null);
  assert.equal(parsed.session.tokensUsed, null);
});

test("counts only completed patch events and de-duplicates changed files", () => {
  const parsed = parse([
    line("event_msg", { type: "task_started", started_at: baseTime / 1_000 }),
    line(
      "response_item",
      {
        type: "custom_tool_call",
        name: "exec",
        call_id: "outer-exec",
        input: "const patch = \"*** Begin Patch\\n*** Update File: src/a.ts\\n-old\\n+new\\n*** End Patch\"; tools.apply_patch(patch);",
      },
      500,
    ),
    line(
      "event_msg",
      {
        type: "patch_apply_end",
        success: false,
        status: "failed",
        changes: {
          "src/ignored.ts": { unified_diff: "--- a/src/ignored.ts\n+++ b/src/ignored.ts\n+ignored" },
        },
      },
      1_000,
    ),
    line(
      "event_msg",
      {
        type: "patch_apply_end",
        success: true,
        status: "completed",
        changes: {
          "src/a.ts": {
            unified_diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-old\n+new\n+extra",
          },
          "src/b.ts": {
            unified_diff: "--- /dev/null\n+++ b/src/b.ts\n@@\n+one\n+two",
          },
        },
      },
      2_000,
    ),
    line(
      "event_msg",
      {
        type: "patch_apply_end",
        success: true,
        status: "completed",
        changes: {
          "src/a.ts": {
            unified_diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@\n+third",
          },
        },
      },
      3_000,
    ),
  ]);

  assert.deepEqual(parsed.session.diff, { added: 5, removed: 1, files: 2 });
});

test("keeps artifacts across turns, de-duplicates paths, and captures local result links", () => {
  const cwd = path.resolve("C:/work/codex-notch");
  const reportPath = path.resolve(cwd, "outputs/report.pdf");
  const chartPath = path.resolve(cwd, "outputs/chart.png");
  const parsed = parse([
    line("session_meta", { type: "session_meta", id: threadId, cwd }),
    line(
      "response_item",
      {
        type: "custom_tool_call",
        name: "apply_patch",
        call_id: "artifact-create",
        input: "*** Begin Patch\n*** Add File: outputs/report.pdf\n+draft\n*** End Patch",
      },
      1_000,
    ),
    line("event_msg", { type: "task_started", started_at: (baseTime + 2_000) / 1_000 }, 2_000),
    line(
      "event_msg",
      {
        type: "agent_message",
        phase: "final",
        message: `완료: [차트](<${chartPath}:42>)`,
      },
      3_000,
    ),
    line(
      "event_msg",
      {
        type: "patch_apply_end",
        success: true,
        status: "completed",
        changes: {
          "outputs/report.pdf": { unified_diff: "--- a/outputs/report.pdf\n+++ b/outputs/report.pdf\n+final" },
        },
      },
      4_000,
    ),
  ]);

  assert.deepEqual(
    parsed.session.artifacts.map((artifact) => [artifact.path, artifact.updatedAt]),
    [
      [reportPath, baseTime + 4_000],
      [chartPath, baseTime + 3_000],
    ],
  );
});

test("keeps only the twenty most recent artifacts", () => {
  const cwd = path.resolve("C:/work/codex-notch");
  const records = [line("session_meta", { type: "session_meta", id: threadId, cwd })];
  for (let index = 0; index < 25; index += 1) {
    records.push(
      line(
        "response_item",
        {
          type: "custom_tool_call",
          name: "apply_patch",
          call_id: `patch-${index}`,
          input: `*** Begin Patch\n*** Add File: outputs/file-${index}.txt\n+data\n*** End Patch`,
        },
        1_000 + index * 1_000,
      ),
    );
  }

  const parsed = parse(records, baseTime + 60_000);
  assert.equal(parsed.session.artifacts.length, 20);
  assert.equal(parsed.session.artifacts[0]?.name, "file-24.txt");
  assert.equal(parsed.session.artifacts[19]?.name, "file-5.txt");
});

test("folds appended rollout bytes into the cached parse without replaying earlier records", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-notch-store-"));
  try {
    const today = new Date();
    const directory = path.join(
      root,
      String(today.getFullYear()),
      String(today.getMonth() + 1).padStart(2, "0"),
      String(today.getDate()).padStart(2, "0"),
    );
    await mkdir(path.join(root, "outputs"), { recursive: true });
    await mkdir(directory, { recursive: true });
    const rollout = path.join(directory, `rollout-2026-07-28T04-00-00-${threadId}.jsonl`);
    const firstArtifact = path.join(root, "outputs", "first.txt");
    const secondArtifact = path.join(root, "outputs", "second.txt");
    await writeFile(firstArtifact, "one", "utf8");
    await utimes(firstArtifact, new Date(baseTime + 2_000), new Date(baseTime + 2_000));
    await writeFile(
      rollout,
      `${[
        line("session_meta", { type: "session_meta", id: threadId, cwd: root }),
        line("event_msg", { type: "task_started", started_at: baseTime / 1_000 }, 1_000),
        line(
          "event_msg",
          {
            type: "patch_apply_end",
            success: true,
            status: "completed",
            changes: {
              "outputs/first.txt": { unified_diff: "--- /dev/null\n+++ b/outputs/first.txt\n+one" },
            },
          },
          2_000,
        ),
      ].join("\n")}\n`,
      "utf8",
    );

    const store = new JsonlSessionStore(root, { titles: async () => new Map<string, string>() });
    let changeCount = 0;
    store.on("change", () => {
      changeCount += 1;
    });

    await store.poll();
    assert.equal(changeCount, 1);
    assert.deepEqual(store.snapshots()[0]?.session.diff, { added: 1, removed: 0, files: 1 });

    await store.poll();
    assert.equal(changeCount, 1);

    await writeFile(secondArtifact, "two", "utf8");
    await utimes(secondArtifact, new Date(baseTime + 3_000), new Date(baseTime + 3_000));
    await appendFile(
      rollout,
      `${line(
        "event_msg",
        {
          type: "patch_apply_end",
          success: true,
          status: "completed",
          changes: {
            "outputs/second.txt": {
              unified_diff: "--- /dev/null\n+++ b/outputs/second.txt\n+two\n+three",
            },
          },
        },
        3_000,
      )}\n`,
      "utf8",
    );
    await store.poll();

    const session = store.snapshots()[0]?.session;
    assert.equal(changeCount, 2);
    assert.deepEqual(session?.diff, { added: 3, removed: 0, files: 2 });
    assert.deepEqual(
      session?.artifacts.map((artifact) => artifact.path),
      [secondArtifact, firstArtifact],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refreshes artifact size, modified time, missing state, and reappearance from the file system", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "codex-notch-artifacts-"));
  const artifactPath = path.join(temporaryRoot, "result.txt");
  try {
    await writeFile(artifactPath, "first", "utf8");
    const firstTime = new Date(baseTime + 10_000);
    await utimes(artifactPath, firstTime, firstTime);
    const parsed = parseSessionJsonl({
      content: [
        line("session_meta", { type: "session_meta", id: threadId, cwd: temporaryRoot }),
        line("event_msg", {
          type: "agent_message",
          phase: "final",
          message: `[결과](${artifactPath})`,
        }),
      ].join("\n"),
      filePath: path.join(temporaryRoot, `rollout-${threadId}.jsonl`),
      modifiedAt: baseTime,
      now: baseTime + 20_000,
    });

    const first = await hydrateSessionArtifacts(parsed.session);
    assert.equal(first.artifacts.length, 1);
    assert.equal(first.artifacts[0]?.exists, true);
    assert.equal(first.artifacts[0]?.size, 5);
    assert.equal(first.artifacts[0]?.updatedAt, firstTime.getTime());

    await writeFile(artifactPath, "second version", "utf8");
    const secondTime = new Date(baseTime + 30_000);
    await utimes(artifactPath, secondTime, secondTime);
    const second = await hydrateSessionArtifacts(first, first.artifacts);
    assert.equal(second.artifacts[0]?.size, 14);
    assert.equal(second.artifacts[0]?.updatedAt, secondTime.getTime());

    await rm(artifactPath, { force: true });
    const missing = await hydrateSessionArtifacts(second, second.artifacts);
    assert.equal(missing.artifacts[0]?.exists, false);
    assert.equal(missing.artifacts[0]?.size, null);

    await writeFile(artifactPath, "back", "utf8");
    const reappearedTime = new Date(baseTime + 40_000);
    await utimes(artifactPath, reappearedTime, reappearedTime);
    const reappeared = await hydrateSessionArtifacts(missing, missing.artifacts);
    const fileInfo = await stat(artifactPath);
    assert.equal(reappeared.artifacts[0]?.exists, true);
    assert.equal(reappeared.artifacts[0]?.size, fileInfo.size);
    assert.equal(reappeared.artifacts[0]?.updatedAt, reappearedTime.getTime());
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("holds completion briefly and then returns to idle", () => {
  const records = [
    line("event_msg", { type: "task_started", started_at: baseTime / 1_000 }, 0),
    line(
      "event_msg",
      { type: "task_complete", started_at: baseTime / 1_000, completed_at: (baseTime + 5_000) / 1_000 },
      5_000,
    ),
  ];

  assert.equal(parse(records, baseTime + 7_000).session.mode, "complete");
  assert.equal(parse(records, baseTime + 14_000).session.mode, "idle");
});

test("keeps the rollout token total and flags a tool call that went quiet", () => {
  const records = [
    line("session_meta", { type: "session_meta", id: threadId, cwd: "C:/work/project" }),
    line("event_msg", { type: "task_started", started_at: baseTime / 1_000 }, 1_000),
    line(
      "event_msg",
      {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 54_730, output_tokens: 574, total_tokens: 55_304 },
          last_token_usage: { total_tokens: 27_687 },
          model_context_window: 353_400,
        },
      },
      2_000,
    ),
    line("response_item", { type: "function_call", name: "shell", call_id: "call-1", input: "{}" }, 3_000),
  ];

  // The running total is restated per turn, so the newest record replaces it.
  const busy = parse(records, baseTime + 4 * 60_000);
  assert.equal(busy.session.tokensUsed, 55_304);
  assert.equal(busy.session.stalledSince, null);

  const quiet = parse(records, baseTime + 9 * 60_000);
  assert.equal(quiet.session.stalledSince, baseTime + 3_000);

  const finished = parse(
    [
      ...records,
      line(
        "event_msg",
        { type: "task_complete", completed_at: (baseTime + 4_000) / 1_000 },
        4_000,
      ),
    ],
    baseTime + 9 * 60_000,
  );
  assert.equal(finished.session.stalledSince, null);
});

test("marks an interrupted turn as stopped", () => {
  const parsed = parse([
    line("event_msg", { type: "task_started", started_at: baseTime / 1_000 }, 0),
    line(
      "event_msg",
      {
        type: "turn_aborted",
        reason: "interrupted",
        started_at: baseTime / 1_000,
        completed_at: (baseTime + 5_000) / 1_000,
      },
      5_000,
    ),
  ]);

  assert.equal(parsed.session.mode, "error");
  assert.equal(parsed.session.phase, "Stopped");
  assert.equal(parsed.session.detail, "interrupted");
  assert.equal(parsed.session.attention, null);
});

test("keeps the concise reasoning summary over a longer commentary message", () => {
  const parsed = parse([
    line("event_msg", { type: "task_started", started_at: baseTime / 1_000 }, 0),
    line("event_msg", { type: "agent_reasoning", text: "**Planning smoke test execution**" }, 1_000),
    line(
      "event_msg",
      {
        type: "agent_message",
        phase: "commentary",
        message:
          "All three runtime checks passed and the detailed validation commentary is intentionally much longer.",
      },
      2_000,
    ),
  ]);

  assert.equal(parsed.session.mode, "working");
  assert.equal(parsed.session.phase, "Working");
  // Neither the reasoning summary nor the commentary message is relayed now;
  // what survives from this record is the plan and the mode, not the prose.
  assert.notEqual(parsed.session.detail, "**Planning smoke test execution**");
  assert.doesNotMatch(parsed.session.detail, /Planning smoke test execution|commentary/);
});

test("classifies desktop, external exec, and subagent session provenance", () => {
  const desktop = parse([
    line("session_meta", {
      type: "session_meta",
      id: threadId,
      source: "vscode",
      originator: "Codex Desktop",
      thread_source: "user",
    }),
  ]);
  assert.equal(desktop.session.origin, "desktop");
  assert.equal(desktop.session.access, "direct");
  assert.equal(desktop.session.openThreadId, threadId);

  const external = parse([
    line("session_meta", {
      type: "session_meta",
      id: threadId,
      source: "exec",
      originator: "codex_exec",
      thread_source: "user",
    }),
  ]);
  assert.equal(external.session.origin, "external");
  assert.equal(external.session.access, "localOnly");
  assert.equal(external.session.openThreadId, null);

  const child = parse([
    line("session_meta", {
      type: "session_meta",
      id: threadId,
      source: { subagent: { other: "guardian" } },
      originator: "Codex Desktop",
      thread_source: "subagent",
      parent_thread_id: "019fa63b-1fc7-7de1-9a2a-c2319008dec9",
    }),
  ]);
  assert.equal(child.session.origin, "subagent");
  assert.equal(child.session.parentThreadId, "019fa63b-1fc7-7de1-9a2a-c2319008dec9");
  assert.equal(child.session.access, "localOnly");
});
