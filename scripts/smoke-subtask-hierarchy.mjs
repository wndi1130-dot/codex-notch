import { writeFile } from "node:fs/promises";
import path from "node:path";

const port = Number(process.argv[2] ?? 9223);
const outputPath = path.resolve(process.argv[3] ?? ".codex/codex-notch-subtask-hierarchy.png");
const captureEnabled = !process.argv.includes("--no-capture");
const targetList = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
const target = targetList.find((candidate) => candidate.title === "Codex Notch");

if (!target?.webSocketDebuggerUrl) throw new Error("Codex Notch debug target was not found");

const socket = new WebSocket(target.webSocketDebuggerUrl);
const pending = new Map();
let nextId = 1;

socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data));
  if (!message.id) return;
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  if (message.error) request.reject(new Error(message.error.message));
  else request.resolve(message.result);
});

await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

function send(method, params = {}) {
  const id = nextId++;
  socket.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
  return response.result.value;
}

let report;
try {
  report = await evaluate(`(async () => {
    const saved = {
      snapshot: structuredClone(snapshot),
      selectedSessionId,
      expanded,
      folded,
      render,
      applyState
    };
    window.__subtaskSmokeState = saved;
    if (folded) {
      await setFolded(false);
      await new Promise((resolve) => setTimeout(resolve, 340));
    }
    if (!expanded) {
      await setExpanded(true);
      await new Promise((resolve) => setTimeout(resolve, 400));
    }

    const now = Date.now();
    const rootId = "019fa6ce-9c15-7193-bc3b-6392929dc9b0";
    const workingChildId = "019fa6ce-9c15-7193-bc3b-6392929dc9b1";
    const attentionChildId = "019fa6ce-9c15-7193-bc3b-6392929dc9b2";
    const root = {
      threadId: rootId,
      title: "Codex Notch 본작업",
      cwdLabel: "codex-notch",
      mode: "working",
      phase: "Working",
      detail: "하위 작업 결과를 통합하는 중",
      model: "gpt-5.6-sol",
      effort: "high",
      startedAt: now - 90_000,
      updatedAt: now,
      completedAt: null,
      plan: [
        { label: "계층 구조 구현", status: "completed" },
        { label: "최종 통합", status: "inProgress" }
      ],
      diff: { added: 5, removed: 1, files: 2 },
      artifacts: [],
      attention: null,
      origin: "desktop",
      parentThreadId: null,
      access: "direct",
      openThreadId: rootId,
      subagents: [],
      timeline: [],
      contextUsed: null,
      tokensUsed: null
    };
    const workingChild = {
      ...root,
      threadId: workingChildId,
      title: "테스트 하위 작업",
      detail: "테스트를 실행하는 중",
      model: "gpt-5.6-terra",
      effort: "max",
      plan: [{ label: "노출되면 안 되는 하위 계획", status: "inProgress" }],
      diff: { added: 777, removed: 333, files: 99 },
      origin: "subagent",
      parentThreadId: rootId,
      access: "parent",
      openThreadId: rootId
    };
    const attention = {
      id: "subtask-permission",
      threadId: attentionChildId,
      kind: "permission",
      label: "Permission required",
      detail: "권한 요청에 응답해야 함",
      createdAt: now,
      openThreadId: rootId
    };
    const attentionChild = {
      ...workingChild,
      threadId: attentionChildId,
      title: "권한 하위 작업",
      mode: "waiting",
      phase: "Permission required",
      detail: "권한 요청에 응답해야 함",
      plan: [{ label: "숨겨진 권한 계획", status: "inProgress" }],
      diff: { added: 999, removed: 999, files: 999 },
      attention
    };
    let pinnedSnapshot = {
      ...saved.snapshot,
      vendor: "codex",
      present: true,
      connected: true,
      primarySessionId: attentionChildId,
      mode: "waiting",
      phase: attention.label,
      detail: attention.detail,
      elapsedMs: 90_000,
      attention,
      sessions: [attentionChild, root, workingChild],
      artifacts: [],
      updatedAt: now
    };
    const rootSnapshot = pinnedSnapshot;
    const savedRender = saved.render;
    render = () => {
      snapshot = pinnedSnapshot;
      savedRender();
    };
    // Live IPC would swap the pinned snapshot back out between renders, which is
    // what currentDisplaySession() and the row click handlers read. Re-pointing
    // applyState at a one-agent focused state also keeps the hub out of the way.
    const savedApplyState = saved.applyState;
    const pinState = () =>
      savedApplyState({ agents: [pinnedSnapshot], focused: pinnedSnapshot.vendor, updatedAt: Date.now() });
    applyState = () => pinState();
    selectedSessionId = null;
    pinState();
    render();
    await new Promise((resolve) => setTimeout(resolve, 140));

    const childRows = [...document.querySelectorAll(".subtask-row")];
    const rootRow = document.querySelector(".session-group .session-row");
    const selectedBefore = selectedSessionId;
    childRows[1]?.click();
    const selectedAfter = selectedSessionId;
    const hierarchy = {
      panelTitle: document.querySelector(".sessions-panel h2")?.textContent ?? "",
      groupCount: document.querySelectorAll(".session-group").length,
      rootRows: document.querySelectorAll(".session-group > .session-row").length,
      childRows: childRows.length,
      childTexts: childRows.map((row) => row.querySelector(".subtask-summary")?.textContent ?? ""),
      childHeights: childRows.map((row) => Math.round(row.getBoundingClientRect().height)),
      rootHeight: Math.round(rootRow?.getBoundingClientRect().height ?? 0),
      childRoles: childRows.map((row) => row.getAttribute("role")),
      childTabIndexes: childRows.map((row) => row.tabIndex),
      detailControls: childRows.map((row) => row.dataset.detailControls),
      childTimes: document.querySelectorAll(".subtasks-list .session-time").length,
      nestedPlans: document.querySelectorAll(".subtasks-list .plan-list").length,
      nestedInstructions: document.querySelectorAll(".subtasks-list #instruction-form").length,
      nestedModelControls: document.querySelectorAll(".subtasks-list .model-toggle").length,
      attentionButtons: childRows.map((row) => row.querySelectorAll(".subtask-open").length),
      selectedBefore,
      selectedAfter,
      rootSelected: rootRow?.classList.contains("selected") ?? false,
      displayThreadId: currentDisplaySession()?.threadId ?? null,
      planProgress: document.querySelector("#plan-progress")?.textContent ?? "",
      diffAdded: document.querySelector("#diff-added")?.textContent ?? "",
      diffRemoved: document.querySelector("#diff-removed")?.textContent ?? "",
      diffFiles: document.querySelector("#diff-files")?.textContent ?? "",
      instructionHidden: document.querySelector("#instruction-form")?.hidden ?? true,
      modelToggleHidden: document.querySelector("#model-toggle")?.hidden ?? true,
      topPhase: document.querySelector("#phase")?.textContent ?? ""
    };

    const orphan = {
      ...workingChild,
      threadId: "019fa6ce-9c15-7193-bc3b-6392929dc9b3",
      parentThreadId: "019fa6ce-9c15-7193-bc3b-6392929dc999",
      openThreadId: null,
      access: "localOnly",
      detail: "독립 하위 작업 상태를 확인하는 중"
    };
    pinnedSnapshot = {
      ...rootSnapshot,
      primarySessionId: orphan.threadId,
      mode: orphan.mode,
      phase: orphan.phase,
      detail: orphan.detail,
      attention: null,
      sessions: [orphan],
      artifacts: []
    };
    selectedSessionId = null;
    pinState();
    render();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const orphanView = {
      displaySession: currentDisplaySession(),
      currentWorkLabel: document.querySelector("#current-work-label")?.textContent ?? "",
      activityGridHidden: document.querySelector("#activity-grid")?.hidden ?? false,
      instructionHidden: document.querySelector("#instruction-form")?.hidden ?? false,
      modelToggleHidden: document.querySelector("#model-toggle")?.hidden ?? false,
      artifactsHidden: document.querySelector("#artifacts-card")?.hidden ?? false,
      orphanRows: document.querySelectorAll(".orphan-subtasks .subtask-row").length,
      connectionState: document.querySelector("#connection-state")?.textContent ?? ""
    };

    pinnedSnapshot = rootSnapshot;
    selectedSessionId = null;
    pinState();
    render();
    await new Promise((resolve) => setTimeout(resolve, 120));
    return { hierarchy, orphanView };
  })()`);

  if (captureEnabled) {
    const capture = await send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: false,
    });
    await writeFile(outputPath, Buffer.from(capture.data, "base64"));
  }
} finally {
  await evaluate(`(async () => {
    const state = window.__subtaskSmokeState;
    if (!state) return;
    render = state.render;
    applyState = state.applyState;
    selectedSessionId = state.selectedSessionId;
    applyState(await window.codexNotch.getState());
    render();
    if (!state.expanded && expanded) {
      await setExpanded(false);
      await new Promise((resolve) => setTimeout(resolve, 340));
    }
    if (state.folded && !folded) {
      await setFolded(true);
      await new Promise((resolve) => setTimeout(resolve, 340));
    }
    delete window.__subtaskSmokeState;
  })()`);
  socket.close();
}

const passed =
  report.hierarchy.panelTitle === "본작업" &&
  report.hierarchy.groupCount === 1 &&
  report.hierarchy.rootRows === 1 &&
  report.hierarchy.childRows === 2 &&
  report.hierarchy.childTexts.every(Boolean) &&
  report.hierarchy.childHeights.every((height) => height === 25) &&
  report.hierarchy.rootHeight > 25 &&
  report.hierarchy.childRoles.every((role) => role === null) &&
  report.hierarchy.childTabIndexes.every((value) => value === -1) &&
  report.hierarchy.detailControls.every((value) => value === "false") &&
  report.hierarchy.childTimes === 0 &&
  report.hierarchy.nestedPlans === 0 &&
  report.hierarchy.nestedInstructions === 0 &&
  report.hierarchy.nestedModelControls === 0 &&
  report.hierarchy.attentionButtons.join("|") === "1|0" &&
  report.hierarchy.selectedBefore === null &&
  report.hierarchy.selectedAfter === null &&
  report.hierarchy.rootSelected === true &&
  report.hierarchy.displayThreadId === "019fa6ce-9c15-7193-bc3b-6392929dc9b0" &&
  report.hierarchy.planProgress === "1/2" &&
  report.hierarchy.diffAdded === "5" &&
  report.hierarchy.diffRemoved === "1" &&
  report.hierarchy.diffFiles === "2" &&
  report.hierarchy.instructionHidden === false &&
  report.hierarchy.modelToggleHidden === false &&
  report.hierarchy.topPhase === "권한 승인" &&
  report.orphanView.displaySession === null &&
  report.orphanView.currentWorkLabel === "하위 작업 상태" &&
  report.orphanView.activityGridHidden === true &&
  report.orphanView.instructionHidden === true &&
  report.orphanView.modelToggleHidden === true &&
  report.orphanView.artifactsHidden === true &&
  report.orphanView.orphanRows === 1 &&
  report.orphanView.connectionState === "본작업 연결 대기";

console.log(JSON.stringify({ passed, outputPath, report }, null, 2));
if (!passed) process.exitCode = 1;
