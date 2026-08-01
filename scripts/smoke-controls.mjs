import { writeFile } from "node:fs/promises";
import path from "node:path";

const port = Number(process.argv[2] ?? 9223);
// Screenshots land beside the other smoke captures rather than in the repo root.
const outputPath = path.resolve(process.argv[3] ?? ".codex/codex-notch-controls.png");
const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
const target = targets.find((candidate) => candidate.title === "Codex Notch");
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

const result = await evaluate(`(async () => {
  const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const initial = { expanded, folded };
  if (folded) {
    await setFolded(false);
    await wait(360);
  }
  await setExpanded(false);
  await wait(360);

  // The model picker and the instruction card only answer for an agent that
  // exposes a Codex thread, so the smoke pins its own Codex snapshot rather than
  // depending on which agent the notch is focused on. The pin has to survive the
  // screenshot, so it is torn down by the caller's second evaluate.
  const now = Date.now();
  const threadId = "019fa6ce-9c15-7193-bc3b-6392929dc9d0";
  window.__controlsSmokeState = { selectedSessionId, expanded: initial.expanded, folded: initial.folded, render, applyState };
  window.__controlsSmokePin = {
    ...structuredClone(snapshot),
    vendor: "codex",
    present: true,
    connected: true,
    primarySessionId: threadId,
    mode: "working",
    phase: "Exec",
    detail: "제어 표면을 점검하는 중",
    elapsedMs: 30_000,
    attention: null,
    artifacts: [],
    // Pinned because the drawer layout asserted below depends on how many rate
    // rows are drawn, and the live agent's quota list changes underneath a run.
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
      title: "제어 표면 점검",
      cwdLabel: "codex-notch",
      mode: "working",
      phase: "Exec",
      detail: "제어 표면을 점검하는 중",
      model: null,
      effort: null,
      startedAt: now - 30_000,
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
    if (window.__controlsSmokePin) snapshot = window.__controlsSmokePin;
    savedRender();
  };
  // Two agents, one of them focused: live IPC cannot swap the pin back out, the
  // hub never covers the controls, and the brand still carries its multi-agent
  // meaning so this smoke keeps testing the real rule.
  const otherAgent = {
    vendor: "claude",
    present: true,
    connected: false,
    primarySessionId: null,
    mode: "idle",
    phase: "Ready",
    detail: "대기 중",
    elapsedMs: 0,
    attention: null,
    sessions: [],
    artifacts: [],
    rateLimits: [],
    updatedAt: now
  };
  const savedApplyState = window.__controlsSmokeState.applyState;
  const pinState = () => savedApplyState({
    agents: [window.__controlsSmokePin, otherAgent],
    focused: window.__controlsSmokePin.vendor,
    updatedAt: Date.now()
  });
  applyState = () => pinState();
  pinState();
  selectedSessionId = threadId;
  window.__controlsSmokeRestore = async () => {
    const saved = window.__controlsSmokeState;
    window.clearTimeout(window.__controlsSmokeWatchdog);
    delete window.__controlsSmokeWatchdog;
    if (!saved) return;
    delete window.__controlsSmokePin;
    delete window.__controlsSmokeState;
    // Set only when the brand click already moved the live pick to the hub.
    if (saved.liveFocus !== undefined) await window.codexNotch.focusAgent(saved.liveFocus);
    render = saved.render;
    applyState = saved.applyState;
    selectedSessionId = saved.selectedSessionId;
    applyState(await window.codexNotch.getState());
    render();
    if (!saved.expanded && expanded) {
      await setExpanded(false);
      await wait(360);
    }
    if (saved.folded && !folded) {
      await setFolded(true);
      await wait(360);
    }
  };
  // A smoke that dies mid-run must not leave the renderer pinned for later runs.
  window.__controlsSmokeWatchdog = window.setTimeout(() => void window.__controlsSmokeRestore(), 60_000);
  render();

  const modelDeadline = Date.now() + 20_000;
  while (modelsLoading && Date.now() < modelDeadline) await wait(100);
  const session = currentDisplaySession();
  const preferenceKey = session?.openThreadId ?? null;
  const savedPreference = preferenceKey && controlPreferences.has(preferenceKey)
    ? { ...controlPreferences.get(preferenceKey) }
    : null;

  const collapsed = { width: innerWidth, height: innerHeight };
  document.querySelector("#sessions-toggle").click();
  await wait(360);
  const arrowOpened = { expanded, width: innerWidth, height: innerHeight };
  document.querySelector("#sessions-toggle").click();
  await wait(360);
  const arrowClosed = { expanded, width: innerWidth, height: innerHeight };

  // The brand mark changed meaning: with a second agent present it is the way
  // back to the hub and must not open the drawer. That call really does reach the
  // main process, so the live pick is read first and put back right after.
  const agentCount = state.agents.length;
  const liveState = await window.codexNotch.getState();
  // Main refuses the hub when only one agent is installed here, so the follow-up
  // assertion has to know how many this machine actually has.
  const liveAgents = liveState.agents.length;
  window.__controlsSmokeState.liveFocus = liveState.focused;
  document.querySelector(".brand").click();
  await wait(420);
  const brandExpanded = expanded;
  const brandFocused = (await window.codexNotch.getState()).focused;
  await window.codexNotch.focusAgent(window.__controlsSmokeState.liveFocus);
  delete window.__controlsSmokeState.liveFocus;
  await wait(160);
  document.querySelector("#limit-ring").click();
  await wait(360);
  const ringOpened = expanded;
  document.querySelector("#limit-ring").click();
  await wait(360);
  const ringClosed = !expanded;

  document.querySelector("#model-toggle").click();
  await wait(420);
  const beforeModel = document.querySelector("#model-value").textContent;
  const beforeEffort = document.querySelector("#effort-value").textContent;
  const popover = document.querySelector("#model-popover");
  const popoverRect = popover.getBoundingClientRect();
  const logoRect = document.querySelector(".brand .agent-mark").getBoundingClientRect();
  const modelToggleRect = document.querySelector("#model-toggle").getBoundingClientRect();
  const modelToggleGap = modelToggleRect.top - logoRect.bottom;
  const popoverOpened = expanded && !popover.hidden;
  document.querySelector("#model-next").click();
  await wait(60);
  const afterModel = document.querySelector("#model-value").textContent;
  document.querySelector("#effort-next").click();
  await wait(60);
  const afterEffort = document.querySelector("#effort-value").textContent;

  const input = document.querySelector("#instruction-input");
  const sendButton = document.querySelector("#instruction-send");
  const inputInitiallyEnabled = !input.disabled;
  input.value = "테스트부터 먼저 확인해줘";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const sendEnabledWithText = !sendButton.disabled;

  const activityGridRect = document.querySelector(".activity-grid").getBoundingClientRect();
  const instructionRect = document.querySelector(".instruction-card").getBoundingClientRect();
  const footerRect = document.querySelector("footer").getBoundingClientRect();
  const layout = {
    viewport: { width: innerWidth, height: innerHeight },
    popoverFits: popoverRect.left >= 0 && popoverRect.right <= innerWidth && popoverRect.bottom <= innerHeight,
    instructionAfterGrid: instructionRect.top >= activityGridRect.bottom,
    footerAfterInstruction: footerRect.top >= instructionRect.bottom,
    footerFits: footerRect.bottom <= innerHeight,
    drawerOverflow: document.querySelector(".drawer").scrollHeight - document.querySelector(".drawer").clientHeight,
  };

  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  if (preferenceKey) {
    if (savedPreference) controlPreferences.set(preferenceKey, savedPreference);
    else controlPreferences.delete(preferenceKey);
  }
  render();

  return {
    initial,
    collapsed,
    arrowOpened,
    arrowClosed,
    agentCount,
    liveAgents,
    brandExpanded,
    brandFocused,
    ringOpened,
    ringClosed,
    modelsLoading,
    modelLoadError,
    modelCount: models.length,
    popoverOpened,
    modelToggleGap,
    beforeModel,
    afterModel,
    beforeEffort,
    afterEffort,
    inputInitiallyEnabled,
    sendEnabledWithText,
    layout,
    apiKeys: Object.keys(window.codexNotch),
  };
})()`);

const capture = await send("Page.captureScreenshot", {
  format: "png",
  fromSurface: true,
  captureBeyondViewport: false,
});
await writeFile(outputPath, Buffer.from(capture.data, "base64"));

await evaluate(`(async () => {
  modelPopoverOpen = false;
  render();
  await new Promise((resolve) => setTimeout(resolve, 80));
  await window.__controlsSmokeRestore();
})()`);
socket.close();

const passed =
  result.collapsed.width >= 500 &&
  result.collapsed.width <= 610 &&
  result.arrowOpened.expanded === true &&
  result.arrowOpened.width >= 790 &&
  result.arrowOpened.width <= 791 &&
  result.arrowOpened.height >= 470 &&
  result.arrowOpened.height <= 471 &&
  result.arrowClosed.expanded === false &&
  result.agentCount === 2 &&
  result.brandExpanded === false &&
  (result.liveAgents > 1 ? result.brandFocused === null : true) &&
  result.ringOpened === true &&
  result.ringClosed === true &&
  result.modelsLoading === false &&
  result.modelLoadError === null &&
  result.modelCount >= 2 &&
  result.popoverOpened === true &&
  result.modelToggleGap >= 2 &&
  result.beforeModel !== result.afterModel &&
  result.inputInitiallyEnabled === true &&
  result.sendEnabledWithText === true &&
  result.layout.popoverFits === true &&
  result.layout.instructionAfterGrid === true &&
  result.layout.footerAfterInstruction === true &&
  result.layout.footerFits === true &&
  result.layout.drawerOverflow <= 0 &&
  result.apiKeys.includes("getModels") &&
  result.apiKeys.includes("sendInstruction") &&
  result.apiKeys.includes("onInstructionStatus");

console.log(JSON.stringify({ passed, outputPath, result }, null, 2));
if (!passed) process.exitCode = 1;
