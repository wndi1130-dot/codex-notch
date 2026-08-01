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
  const response = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
  return response.result.value;
}

async function mouseClick(point) {
  await send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: point.x,
    y: point.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: point.x,
    y: point.y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

async function touch(point) {
  await send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: point.x, y: point.y, radiusX: 2, radiusY: 2, force: 1 }],
  });
  await send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

const initial = await evaluate(`(async () => {
  const state = { expanded, folded };
  if (folded) {
    await setFolded(false);
    await new Promise((resolve) => setTimeout(resolve, 360));
  }
  if (!expanded) {
    await setExpanded(true);
    await new Promise((resolve) => setTimeout(resolve, 420));
  }

  // The instruction card only answers for an agent that exposes a Codex thread,
  // so the smoke pins its own Codex snapshot instead of depending on whichever
  // agent the notch happens to be focused on. Restoring lives in the last step
  // and in the caller's finally, because leaving the pin behind would poison
  // every later smoke against the same window.
  window.__instructionSmokeState = { snapshot: structuredClone(snapshot), selectedSessionId, render, applyState, state };
  const now = Date.now();
  const threadId = "019fa6ce-9c15-7193-bc3b-6392929dc9c0";
  window.__instructionSmokePin = {
    ...structuredClone(snapshot),
    vendor: "codex",
    present: true,
    connected: true,
    primarySessionId: threadId,
    mode: "working",
    phase: "Exec",
    detail: "지시 입력 경로를 점검하는 중",
    elapsedMs: 45_000,
    attention: null,
    artifacts: [],
    // The click points below are read off the laid-out drawer, so the number of
    // rate rows is pinned instead of inherited from whichever agent is live.
    rateLimits: [{
      id: "codex:weekly",
      label: "Codex · weekly",
      usedPercent: 18,
      remainingPercent: 82,
      resetsAt: now + 3_600_000,
      windowMinutes: 10_080
    }],
    sessions: [{
      threadId,
      title: "지시 입력 점검",
      cwdLabel: "codex-notch",
      mode: "working",
      phase: "Exec",
      detail: "지시 입력 경로를 점검하는 중",
      model: null,
      effort: null,
      startedAt: now - 45_000,
      updatedAt: now,
      completedAt: null,
      plan: [],
      diff: { added: 0, removed: 0, files: 0 },
      artifacts: [],
      attention: null,
      origin: "desktop",
      parentThreadId: null,
      access: "direct",
      openThreadId: threadId,
      subagents: [],
      timeline: [],
      contextUsed: null,
      tokensUsed: null
    }],
    updatedAt: now
  };
  const savedRender = render;
  render = () => {
    if (window.__instructionSmokePin) snapshot = window.__instructionSmokePin;
    savedRender();
  };
  // Live IPC keeps landing while the smoke runs and would swap the pinned
  // snapshot back out between renders — which is exactly what the input listener
  // and currentDisplaySession() read. Re-point applyState at a one-agent focused
  // state instead of disabling it, so the hub never covers the card under test.
  const savedApplyState = window.__instructionSmokeState.applyState;
  const pinState = () => savedApplyState({
    agents: [window.__instructionSmokePin],
    focused: window.__instructionSmokePin.vendor,
    updatedAt: Date.now()
  });
  applyState = () => pinState();
  pinState();
  selectedSessionId = threadId;

  window.__instructionSmokeRestore = async () => {
    const saved = window.__instructionSmokeState;
    window.clearTimeout(window.__instructionSmokeWatchdog);
    delete window.__instructionSmokeWatchdog;
    if (!saved) return;
    delete window.__instructionSmokePin;
    delete window.__instructionSmokeState;
    render = saved.render;
    applyState = saved.applyState;
    selectedSessionId = saved.selectedSessionId;
    applyState(await window.codexNotch.getState());
    render();
    if (!saved.state.expanded && expanded) {
      await setExpanded(false);
      await new Promise((resolve) => setTimeout(resolve, 360));
    }
    if (saved.state.folded && !folded) {
      await setFolded(true);
      await new Promise((resolve) => setTimeout(resolve, 360));
    }
  };
  // A smoke that dies mid-run must not leave the renderer pinned to a fake
  // snapshot for every later run against the same window.
  window.__instructionSmokeWatchdog = window.setTimeout(
    () => void window.__instructionSmokeRestore(),
    60_000,
  );

  render();
  await new Promise((resolve) => setTimeout(resolve, 120));
  const input = document.querySelector("#instruction-input");
  const sendButton = document.querySelector("#instruction-send");
  const label = document.querySelector(".instruction-label") ?? document.querySelector(".instruction-heading .eyebrow");
  const inputRect = input.getBoundingClientRect();
  const labelRect = label.getBoundingClientRect();
  const sendRect = sendButton.getBoundingClientRect();
  const session = currentDisplaySession();
  return {
    state,
    inputDisabled: input.disabled,
    sendDisabled: sendButton.disabled,
    status: document.querySelector("#instruction-status").textContent,
    sessionAccess: session?.access ?? null,
    openThreadId: session?.openThreadId ?? null,
    modelsLoading,
    modelLoadError,
    labelTag: label.tagName,
    labelFor: label.htmlFor ?? "",
    pointerEvents: getComputedStyle(input).pointerEvents,
    hitTarget: document.elementFromPoint(inputRect.left + inputRect.width / 2, inputRect.top + inputRect.height / 2)?.id ?? "",
    inputPoint: { x: inputRect.left + inputRect.width / 2, y: inputRect.top + inputRect.height / 2 },
    labelPoint: { x: labelRect.left + labelRect.width / 2, y: labelRect.top + labelRect.height / 2 },
    sendPoint: { x: sendRect.left + sendRect.width / 2, y: sendRect.top + sendRect.height / 2 }
  };
})()`);

const availability = await evaluate(`(() => {
  const session = currentDisplaySession();
  const threadId = session?.openThreadId ?? null;
  const savedLoading = modelsLoading;
  const savedError = modelLoadError;
  const hadStatus = threadId ? instructionStatuses.has(threadId) : false;
  const savedStatus = threadId ? instructionStatuses.get(threadId) : null;
  modelsLoading = true;
  render();
  const whileLoading = {
    inputDisabled: document.querySelector("#instruction-input").disabled,
    sendDisabled: document.querySelector("#instruction-send").disabled
  };
  modelsLoading = savedLoading;
  modelLoadError = savedError;
  if (threadId) {
    instructionStatuses.set(threadId, {
      threadId,
      state: "running",
      message: "모의 실행 중",
      model: null,
      effort: null,
      updatedAt: Date.now()
    });
  }
  render();
  const whileBusy = {
    inputDisabled: document.querySelector("#instruction-input").disabled,
    sendDisabled: document.querySelector("#instruction-send").disabled
  };
  if (threadId) {
    if (hadStatus && savedStatus) instructionStatuses.set(threadId, savedStatus);
    else instructionStatuses.delete(threadId);
  }
  render();
  return { whileLoading, whileBusy };
})()`);

const completedUi = await evaluate(`(() => {
  const activePin = window.__instructionSmokePin;
  const savedSelection = selectedSessionId;
  const session = currentDisplaySession();
  if (!session?.openThreadId) return { available: false };
  const completed = {
    ...session,
    threadId: "019fa6ce-9c15-7193-bc3b-6392929dc900",
    title: "완료된 Codex 작업",
    mode: "idle",
    phase: "Ready",
    detail: "Task complete",
    updatedAt: Date.now() - 5 * 60_000,
    completedAt: Date.now() - 5 * 60_000,
    access: "direct",
    openThreadId: session.openThreadId
  };
  window.__instructionSmokePin = {
    ...activePin,
    primarySessionId: completed.threadId,
    mode: "idle",
    phase: "Ready",
    detail: "Task complete",
    sessions: [completed]
  };
  selectedSessionId = completed.threadId;
  render();
  const input = document.querySelector("#instruction-input");
  input.value = "완료된 작업을 이어서 진행해줘";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const result = {
    available: true,
    panelTitle: document.querySelector(".sessions-panel h2").textContent,
    selectedTitle: document.querySelector(".session-row strong").textContent,
    inputDisabled: input.disabled,
    sendDisabled: document.querySelector("#instruction-send").disabled,
    sendLabel: document.querySelector("#instruction-send").textContent,
    status: document.querySelector("#instruction-status").textContent,
    selectedThreadId: currentDisplaySession()?.openThreadId ?? null
  };
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  window.__instructionSmokePin = activePin;
  selectedSessionId = savedSelection;
  render();
  return result;
})()`);

await mouseClick(initial.inputPoint);
const mouseFocused = await evaluate(`document.activeElement?.id === "instruction-input"`);
await evaluate(`document.querySelector("#instruction-input").blur()`);
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
await touch(initial.inputPoint);
await new Promise((resolve) => setTimeout(resolve, 80));
const inputTouchFocused = await evaluate(`document.activeElement?.id === "instruction-input"`);
await evaluate(`document.querySelector("#instruction-input").blur()`);
await touch(initial.labelPoint);
await new Promise((resolve) => setTimeout(resolve, 80));
const labelTouchFocused = await evaluate(`document.activeElement?.id === "instruction-input"`);
await send("Emulation.setTouchEmulationEnabled", { enabled: false, maxTouchPoints: 1 });

await evaluate(`(() => {
  const form = document.querySelector("#instruction-form");
  const input = document.querySelector("#instruction-input");
  window.__instructionTouchSubmitCount = 0;
  window.__instructionTouchBlocker = (event) => {
    window.__instructionTouchSubmitCount += 1;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  form.addEventListener("submit", window.__instructionTouchBlocker, true);
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
})()`);
await mouseClick(initial.inputPoint);
await send("Input.insertText", { text: "터치 동작 점검" });
await new Promise((resolve) => setTimeout(resolve, 80));
const sendEnabledWithText = await evaluate(`!document.querySelector("#instruction-send").disabled`);
if (sendEnabledWithText) await mouseClick(initial.sendPoint);
await new Promise((resolve) => setTimeout(resolve, 80));

const final = await evaluate(`(async () => {
  const form = document.querySelector("#instruction-form");
  const input = document.querySelector("#instruction-input");
  const result = {
    submitCount: window.__instructionTouchSubmitCount ?? 0,
    expanded,
    activeElement: document.activeElement?.id ?? "",
    inputValue: input.value,
    sendDisabled: document.querySelector("#instruction-send").disabled
  };
  if (window.__instructionTouchBlocker) {
    form.removeEventListener("submit", window.__instructionTouchBlocker, true);
  }
  delete window.__instructionTouchBlocker;
  delete window.__instructionTouchSubmitCount;
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await window.__instructionSmokeRestore();
  return result;
})()`);

socket.close();

const report = {
  initial,
  availability,
  completedUi,
  mouseFocused,
  inputTouchFocused,
  labelTouchFocused,
  sendEnabledWithText,
  final,
};

const passed =
  initial.inputDisabled === false &&
  initial.pointerEvents === "auto" &&
  initial.hitTarget === "instruction-input" &&
  initial.labelTag === "LABEL" &&
  initial.labelFor === "instruction-input" &&
  availability.whileLoading.inputDisabled === false &&
  availability.whileLoading.sendDisabled === true &&
  availability.whileBusy.inputDisabled === false &&
  availability.whileBusy.sendDisabled === true &&
  completedUi.available === true &&
  completedUi.panelTitle === "본작업" &&
  completedUi.selectedTitle === "완료된 Codex 작업" &&
  completedUi.inputDisabled === false &&
  completedUi.sendDisabled === false &&
  completedUi.sendLabel === "계속하기" &&
  completedUi.status === "선택한 Codex 작업의 다음 턴으로 바로 전송됩니다." &&
  completedUi.selectedThreadId === initial.openThreadId &&
  mouseFocused === true &&
  inputTouchFocused === true &&
  labelTouchFocused === true &&
  sendEnabledWithText === true &&
  final.submitCount === 1 &&
  final.expanded === true;

console.log(JSON.stringify({ passed, report }, null, 2));
if (!passed) process.exitCode = 1;
