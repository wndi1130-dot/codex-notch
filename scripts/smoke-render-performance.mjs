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
  const saved = {
    selectedSessionId,
    expanded,
    folded,
    render,
    applyState
  };
  const savedRender = saved.render;
  let pinnedSnapshot = null;
  try {
    // render() returns before touching the drawer while the notch is folded, so
    // none of the nodes inspected below exist until it is open.
    if (folded) {
      await setFolded(false);
      await new Promise((resolve) => setTimeout(resolve, 360));
    }
    if (!expanded) {
      await setExpanded(true);
      await new Promise((resolve) => setTimeout(resolve, 420));
    }
    render = () => {
      if (pinnedSnapshot) snapshot = pinnedSnapshot;
      savedRender();
    };
    // Live IPC keeps arriving during the run and would swap the pinned snapshot
    // back out between renders. Re-point applyState at a one-agent focused state
    // instead of disabling it, so the hub never steals the skin being measured.
    const baseSnapshot = structuredClone(snapshot);
    const savedApplyState = saved.applyState;
    const pinState = () =>
      savedApplyState({ agents: [pinnedSnapshot], focused: pinnedSnapshot.vendor, updatedAt: Date.now() });
    applyState = () => pinState();

    const startedAt = Date.now() - 75_000;
    const sessions = Array.from({ length: 8 }, (_, index) => ({
      threadId: "019fa6ce-9c15-7193-bc3b-6392929dc9" + String(index),
      title: "성능 검사 " + String(index + 1),
      cwdLabel: "codex-notch",
      mode: "working",
      phase: "Exec",
      // The last row is left without a detail on purpose: the row line falls back
      // to the localized phase there, which is what still covers "Exec" -> "명령 실행".
      detail: index === 0
        ? "동일 데이터 렌더링 최적화 검사"
        : index === 7 ? "" : "백그라운드 작업 " + String(index + 1),
      model: null,
      effort: null,
      startedAt,
      updatedAt: Date.now(),
      completedAt: null,
      plan: index === 0 ? [
        { label: "DOM 재사용 확인", status: "completed" },
        { label: "스크롤 유지 확인", status: "inProgress" }
      ] : [],
      diff: index === 0 ? { added: 12, removed: 4, files: 3 } : { added: 0, removed: 0, files: 0 },
      artifacts: [],
      attention: null,
      origin: "desktop",
      parentThreadId: null,
      access: "direct",
      openThreadId: "019fa6ce-9c15-7193-bc3b-6392929dc9" + String(index),
      subagents: [],
      timeline: [],
      contextUsed: null,
      tokensUsed: null
    }));

    selectedSessionId = sessions[0].threadId;
    // The vendor is pinned too, so the measurement does not change with whichever
    // agent the notch happens to be focused on when the smoke runs.
    pinnedSnapshot = {
      ...baseSnapshot,
      vendor: "codex",
      present: true,
      connected: true,
      primarySessionId: sessions[0].threadId,
      mode: "working",
      phase: "Exec",
      detail: sessions[0].detail,
      elapsedMs: 75_000,
      attention: null,
      sessions,
      artifacts: [],
      rateLimits: [{
        id: "codex:primary",
        label: "Codex · session",
        usedPercent: 18,
        remainingPercent: 82,
        resetsAt: Date.now() + 3_600_000,
        windowMinutes: 300
      }],
      updatedAt: Date.now()
    };
    pinState();
    render();
    await new Promise((resolve) => setTimeout(resolve, 80));

    const sessionsList = document.querySelector("#sessions-list");
    const firstRow = sessionsList.querySelector(".session-row");
    const firstPlan = document.querySelector("#plan-list .plan-step");
    const firstRate = document.querySelector("#rate-list .rate-item");
    sessionsList.scrollTop = 72;
    const scrollBefore = sessionsList.scrollTop;
    const started = performance.now();
    for (let index = 0; index < 120; index += 1) {
      pinnedSnapshot = {
        ...pinnedSnapshot,
        elapsedMs: pinnedSnapshot.elapsedMs + 1_000,
        updatedAt: pinnedSnapshot.updatedAt + 1_000
      };
      snapshot = pinnedSnapshot;
      render();
    }
    const renderMilliseconds = performance.now() - started;

    const rowLines = [...sessionsList.querySelectorAll(".session-copy > span")];
    const rateLabelNode = document.querySelector("#rate-list .rate-item > span");
    return {
      renderMilliseconds,
      rowReused: firstRow === sessionsList.querySelector(".session-row"),
      planReused: firstPlan === document.querySelector("#plan-list .plan-step"),
      rateReused: firstRate === document.querySelector("#rate-list .rate-item"),
      scrollBefore,
      scrollAfter: sessionsList.scrollTop,
      rowCount: rowLines.length,
      // "<접근 라벨> · <활동> · <경과 시간>" — the detail wins over the phase.
      phaseLabel: rowLines[0]?.textContent,
      phaseFallbackLabel: rowLines[7]?.textContent,
      connectionState: document.querySelector("#connection-state")?.textContent,
      rateLabel: rateLabelNode?.textContent,
      rateLabelTitle: rateLabelNode?.title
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
  result.renderMilliseconds < 150 &&
  result.rowReused === true &&
  result.planReused === true &&
  result.rateReused === true &&
  result.scrollBefore > 0 &&
  result.scrollAfter === result.scrollBefore &&
  result.rowCount === 8 &&
  result.phaseLabel.startsWith("본작업 · 동일 데이터 렌더링 최적화 검사 · ") &&
  /\d/u.test(result.phaseLabel) &&
  result.phaseFallbackLabel.startsWith("본작업 · 명령 실행 · ") &&
  result.connectionState === "로컬 · 실시간" &&
  result.rateLabel === "세션 활동량" &&
  result.rateLabelTitle === "Codex · session";

console.log(JSON.stringify({ passed, result }, null, 2));
if (!passed) process.exitCode = 1;
