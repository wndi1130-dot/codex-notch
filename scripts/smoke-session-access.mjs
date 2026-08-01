const port = Number(process.argv[2] ?? 9223);
const targetList = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
const target = targetList.find((candidate) => candidate.title === "Codex Notch");

if (!target?.webSocketDebuggerUrl) {
  throw new Error("Codex Notch debug target was not found");
}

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
  const result = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}

const result = await evaluate(`(async () => {
  const saved = { selectedSessionId, expanded, folded, render, applyState };
  const savedRender = saved.render;
  let pinnedSnapshot = null;
  try {
    // Session rows only exist once the drawer is open — render() returns early
    // while the notch is folded.
    if (folded) {
      await setFolded(false);
      await new Promise((resolve) => setTimeout(resolve, 360));
    }
    if (!expanded) {
      await setExpanded(true);
      await new Promise((resolve) => setTimeout(resolve, 420));
    }

    const directId = "019fa6ce-9c15-7193-bc3b-6392929dc91a";
    const externalId = "019fa721-90da-78c2-9274-f2efa8cb69d6";
    const baseSession = {
      title: "project",
      cwdLabel: "project",
      mode: "working",
      phase: "Working",
      model: null,
      effort: null,
      startedAt: Date.now() - 20_000,
      updatedAt: Date.now(),
      completedAt: null,
      artifacts: [],
      attention: null,
      subagents: [],
      timeline: [],
      contextUsed: null,
      tokensUsed: null
    };
    const direct = {
      ...baseSession,
      threadId: directId,
      detail: "Running the main Codex task",
      plan: [],
      diff: { added: 0, removed: 0, files: 0 },
      origin: "desktop",
      parentThreadId: null,
      access: "direct",
      openThreadId: directId
    };
    const external = {
      ...baseSession,
      threadId: externalId,
      detail: "**Auditing delegated Codex output**",
      plan: [
        { label: "Collect output", status: "completed" },
        { label: "Audit evidence", status: "inProgress" }
      ],
      diff: { added: 14, removed: 3, files: 2 },
      origin: "external",
      parentThreadId: null,
      access: "localOnly",
      openThreadId: null
    };

    const baseSnapshot = structuredClone(snapshot);
    render = () => {
      if (pinnedSnapshot) snapshot = pinnedSnapshot;
      savedRender();
    };
    // Live IPC would otherwise swap the pinned snapshot back out between renders.
    // Re-pointing applyState at a one-agent focused state also keeps the hub from
    // covering the session list under test.
    const savedApplyState = saved.applyState;
    const pinState = () =>
      savedApplyState({ agents: [pinnedSnapshot], focused: pinnedSnapshot.vendor, updatedAt: Date.now() });
    applyState = () => pinState();
    selectedSessionId = null;
    pinnedSnapshot = {
      ...baseSnapshot,
      vendor: "codex",
      present: true,
      connected: true,
      primarySessionId: directId,
      mode: direct.mode,
      phase: direct.phase,
      detail: direct.detail,
      elapsedMs: 20_000,
      attention: null,
      sessions: [direct, external],
      artifacts: [],
      updatedAt: Date.now()
    };
    pinState();
    render();
    await new Promise((resolve) => setTimeout(resolve, 80));

    const directRow = document.querySelector('[data-thread-id="' + directId + '"]');
    const externalRow = document.querySelector('[data-thread-id="' + externalId + '"]');
    const started = performance.now();
    externalRow.click();
    const selectionMs = performance.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 80));
    const selectedExternalRow = document.querySelector('[data-thread-id="' + externalId + '"]');

    return {
      selectionMs,
      selectedSessionId,
      directOpenButtons: directRow.querySelectorAll(".session-open").length,
      externalOpenButtons: externalRow.querySelectorAll(".session-open").length,
      externalBadge: externalRow.querySelector(".session-access-badge")?.textContent,
      externalSelected: selectedExternalRow?.classList.contains("selected") ?? false,
      centerSummary: document.querySelector("#phase").textContent,
      connectionState: document.querySelector("#connection-state").textContent,
      planProgress: document.querySelector("#plan-progress").textContent,
      diffAdded: document.querySelector("#diff-added").textContent,
      diffRemoved: document.querySelector("#diff-removed").textContent,
      diffFiles: document.querySelector("#diff-files").textContent
    };
  } finally {
    pinnedSnapshot = null;
    render = savedRender;
    applyState = saved.applyState;
    selectedSessionId = saved.selectedSessionId;
    applyState(await window.codexNotch.getState());
    render();
    if (!saved.expanded && expanded) {
      await setExpanded(false);
      await new Promise((resolve) => setTimeout(resolve, 360));
    }
    if (saved.folded && !folded) {
      await setFolded(true);
      await new Promise((resolve) => setTimeout(resolve, 360));
    }
  }
})()`);

socket.close();

const passed =
  result.selectionMs < 100 &&
  result.selectedSessionId === "019fa721-90da-78c2-9274-f2efa8cb69d6" &&
  result.directOpenButtons === 1 &&
  result.externalOpenButtons === 0 &&
  result.externalBadge === "로컬" &&
  result.externalSelected === true &&
  result.centerSummary === "위임된 Codex 결과를 점검하는 중" &&
  result.connectionState === "로컬 미리보기" &&
  result.planProgress === "1/2" &&
  result.diffAdded === "14" &&
  result.diffRemoved === "3" &&
  result.diffFiles === "2";

console.log(JSON.stringify({ passed, result }, null, 2));
if (!passed) process.exitCode = 1;
