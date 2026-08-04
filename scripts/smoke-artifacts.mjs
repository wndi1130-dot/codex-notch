import { writeFile } from "node:fs/promises";
import path from "node:path";

const port = Number(process.argv[2] ?? 9223);
const outputPath = path.resolve(process.argv[3] ?? ".codex/codex-notch-artifacts.png");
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
    const initial = { snapshot: structuredClone(snapshot), selectedSessionId, expanded, folded, render, applyState };
    window.__artifactSmokeState = initial;
    if (folded) {
      await setFolded(false);
      await new Promise((resolve) => setTimeout(resolve, 340));
    }
    if (!expanded) {
      await setExpanded(true);
      await new Promise((resolve) => setTimeout(resolve, 400));
    }

    const now = Date.now();
    const existing = currentDisplaySession();
    const session = {
      threadId: "019fa6ce-9c15-7193-bc3b-6392929dc9aa",
      title: "산출물 미리보기",
      cwdLabel: "codex-notch",
      mode: "complete",
      phase: "Complete",
      detail: "산출물 카드 최종 레이아웃을 확인했습니다.",
      model: "gpt-5.6-sol",
      effort: "high",
      startedAt: now - 92_000,
      updatedAt: now,
      completedAt: now,
      plan: existing?.plan ?? [
        { label: "산출물 수집", status: "completed" },
        { label: "파일 갱신 감지", status: "completed" }
      ],
      diff: { added: 184, removed: 12, files: 6 },
      artifacts: [],
      attention: null,
      origin: "desktop",
      parentThreadId: null,
      access: "direct",
      openThreadId: "019fa6ce-9c15-7193-bc3b-6392929dc9aa",
      subagents: [],
      timeline: [],
      contextUsed: null,
      tokensUsed: null
    };
    let pinnedSnapshot = {
      ...initial.snapshot,
      vendor: "codex",
      present: true,
      connected: true,
      primarySessionId: session.threadId,
      mode: session.mode,
      phase: session.phase,
      detail: session.detail,
      sessions: [session],
      artifacts: [],
      // The block heights asserted below shift with the number of rate rows, so
      // the quota list is pinned rather than inherited from the live agent.
      rateLimits: [{
        id: "codex:weekly",
        label: "Codex · weekly",
        usedPercent: 18,
        remainingPercent: 82,
        resetsAt: now + 3_600_000,
        windowMinutes: 10_080
      }]
    };
    const savedRender = initial.render;
    render = () => {
      snapshot = pinnedSnapshot;
      savedRender();
    };
    // Live IPC would swap the pinned snapshot back out between renders, and the
    // artifact list is exactly what those updates carry. Re-pointing applyState at
    // a one-agent focused state also keeps the hub off the card under test.
    const savedApplyState = initial.applyState;
    const pinState = () =>
      savedApplyState({ agents: [pinnedSnapshot], focused: pinnedSnapshot.vendor, updatedAt: Date.now() });
    applyState = () => pinState();
    pinState();
    selectedSessionId = session.threadId;
    render();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const card = document.querySelector("#artifacts-card");
    const empty = {
      hidden: card.hidden,
      hasClass: document.body.classList.contains("has-artifacts"),
      rows: document.querySelectorAll(".artifact-row").length
    };

    const artifacts = [
      {
        path: "C:\\\\Users\\\\example\\\\Documents\\\\Codex\\\\final-report.pdf",
        name: "final-report.pdf",
        relativePath: "outputs\\\\final-report.pdf",
        source: "declared",
        updatedAt: now - 21_000,
        size: 2_486_272,
        exists: true
      },
      {
        path: "C:\\\\Users\\\\example\\\\Documents\\\\Codex\\\\analysis-data.xlsx",
        name: "analysis-data.xlsx",
        relativePath: "outputs\\\\analysis-data.xlsx",
        source: "declared",
        updatedAt: now - 84_000,
        size: 183_296,
        exists: true
      }
    ];
    pinnedSnapshot = {
      ...pinnedSnapshot,
      sessions: [{ ...session, artifacts }],
      artifacts
    };
    pinState();
    render();
    await new Promise((resolve) => setTimeout(resolve, 140));

    const panel = document.querySelector(".activity-panel");
    const drawer = document.querySelector(".drawer");
    const instruction = document.querySelector("#instruction-form");
    const reasoning = document.querySelector(".reasoning-card");
    const activityGrid = document.querySelector(".activity-grid");
    const footer = document.querySelector("footer");
    const rows = [...document.querySelectorAll(".artifact-row")];
    const cardRect = card.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const drawerRect = drawer.getBoundingClientRect();
    const instructionRect = instruction.getBoundingClientRect();
    const reasoningRect = reasoning.getBoundingClientRect();
    const activityGridRect = activityGrid.getBoundingClientRect();
    const footerRect = footer.getBoundingClientRect();
    const populated = {
      hidden: card.hidden,
      hasClass: document.body.classList.contains("has-artifacts"),
      count: document.querySelector("#artifacts-count").textContent,
      status: document.querySelector("#artifacts-status").textContent,
      rows: rows.length,
      names: rows.map((row) => row.querySelector(".artifact-copy strong")?.textContent ?? ""),
      metadata: rows.map((row) => row.querySelector(".artifact-copy span")?.textContent ?? ""),
      openButtons: rows.map((row) => !row.querySelector(".artifact-open")?.disabled),
      revealButtons: rows.map((row) => !row.querySelector(".artifact-reveal")?.disabled),
      cardHeight: Math.round(cardRect.height),
      blockHeights: {
        reasoning: Math.round(reasoningRect.height),
        activityGrid: Math.round(activityGridRect.height),
        artifacts: Math.round(cardRect.height),
        instruction: Math.round(instructionRect.height),
        footer: Math.round(footerRect.height)
      },
      panelFits: panel.scrollHeight <= panel.clientHeight + 1,
      cardInsidePanel: cardRect.top >= panelRect.top && cardRect.bottom <= panelRect.bottom,
      instructionInsideDrawer: instructionRect.top >= drawerRect.top && instructionRect.bottom <= drawerRect.bottom,
      footerInsideDrawer: footerRect.top >= drawerRect.top && footerRect.bottom <= drawerRect.bottom,
      footerInsidePanel: footerRect.top >= panelRect.top && footerRect.bottom <= panelRect.bottom,
      drawerBottom: Math.round(drawerRect.bottom),
      footerBottom: Math.round(footerRect.bottom),
      viewport: { width: innerWidth, height: innerHeight }
    };
    return { empty, populated };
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
    const state = window.__artifactSmokeState;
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
    delete window.__artifactSmokeState;
  })()`);
  socket.close();
}

const passed =
  report.empty.hidden === true &&
  report.empty.hasClass === false &&
  report.empty.rows === 0 &&
  report.populated.hidden === false &&
  report.populated.hasClass === true &&
  report.populated.count === "2개" &&
  report.populated.rows === 2 &&
  report.populated.names.join("|") === "final-report.pdf|analysis-data.xlsx" &&
  report.populated.metadata.every((value) => value.includes("갱신")) &&
  report.populated.openButtons.every(Boolean) &&
  report.populated.revealButtons.every(Boolean) &&
  report.populated.cardHeight <= 72 &&
  report.populated.blockHeights.reasoning <= 50 &&
  report.populated.blockHeights.activityGrid <= 120 &&
  report.populated.panelFits === true &&
  report.populated.cardInsidePanel === true &&
  report.populated.instructionInsideDrawer === true &&
  report.populated.footerInsideDrawer === true &&
  report.populated.footerInsidePanel === true;

console.log(JSON.stringify({ passed, outputPath, report }, null, 2));
if (!passed) process.exitCode = 1;
