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
  const saved = { selectedSessionId, folded, render, applyState };
  const savedRender = saved.render;
  let pinnedSnapshot = null;
  const phaseElement = document.querySelector("#phase");
  const statusElement = document.querySelector("#status-core");
  const compactElement = document.querySelector("#compact-line");

  try {
    if (saved.folded) {
      await setFolded(false);
      await new Promise((resolve) => setTimeout(resolve, 360));
    }

    const baseSnapshot = {
      ...structuredClone(snapshot),
      vendor: "codex",
      present: true,
      primarySessionId: null,
      sessions: [],
      artifacts: [],
      mode: "working",
      phase: "Exec",
      attention: null
    };
    render = () => {
      if (pinnedSnapshot) snapshot = pinnedSnapshot;
      savedRender();
    };
    // Live IPC would swap the pinned snapshot back out between renders, and the
    // hub would cover the summary line this smoke measures.
    const savedApplyState = saved.applyState;
    const pinState = () =>
      savedApplyState({ agents: [pinnedSnapshot], focused: pinnedSnapshot.vendor, updatedAt: Date.now() });
    applyState = () => pinState();
    selectedSessionId = null;
    pinnedSnapshot = {
      ...baseSnapshot,
      detail: "**Planning smoke test execution**",
      elapsedMs: 32_000
    };
    pinState();
    render();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const normal = {
      text: phaseElement.textContent,
      width: window.innerWidth,
      wrapped: document.body.classList.contains("summary-wrap"),
      clipped: phaseElement.scrollWidth > phaseElement.clientWidth + 1
    };

    const longSource =
      "**Reviewing session status rendering and validating responsive summary measurements " +
      "across multiple active task states without omitting the current operation or clipping any visible words**";
    const expectedLongText = localizeActivityText(cleanDisplayText(longSource));
    pinnedSnapshot = {
      ...baseSnapshot,
      detail: longSource,
      elapsedMs: 33_000
    };
    pinState();
    render();
    await new Promise((resolve) => setTimeout(resolve, 420));

    const long = {
      textPreserved: phaseElement.textContent === expectedLongText,
      width: window.innerWidth,
      wrapped: document.body.classList.contains("summary-wrap"),
      horizontalClip: phaseElement.scrollWidth > phaseElement.clientWidth + 1,
      verticalClip: phaseElement.scrollHeight > statusElement.clientHeight,
      compactDisplay: getComputedStyle(compactElement).display
    };

    return { normal, long };
  } finally {
    pinnedSnapshot = null;
    render = savedRender;
    applyState = saved.applyState;
    selectedSessionId = saved.selectedSessionId;
    applyState(await window.codexNotch.getState());
    render();
    if (saved.folded && !folded) await setFolded(true);
    await new Promise((resolve) => setTimeout(resolve, 320));
  }
})()`);

socket.close();

const passed =
  result.normal.text === "스모크 테스트 실행을 계획하는 중" &&
  result.normal.width >= 500 &&
  result.normal.width <= 501 &&
  result.normal.wrapped === false &&
  result.normal.clipped === false &&
  result.long.textPreserved === true &&
  result.long.width >= 500 &&
  result.long.width <= 501 &&
  result.long.horizontalClip === false &&
  result.long.verticalClip === false &&
  (result.long.wrapped
    ? result.long.compactDisplay === "none"
    : result.long.compactDisplay === "flex");

console.log(JSON.stringify({ passed, ...result }, null, 2));
if (!passed) process.exitCode = 1;
