import { writeFile } from "node:fs/promises";
import path from "node:path";

const port = Number(process.argv[2] ?? 9223);
const outputPath = path.resolve(process.argv[3] ?? "codex-notch-expanded.png");
const restoreCollapsed = process.argv.includes("--restore-collapsed");
const assertActiveLayout = process.argv.includes("--assert-active-layout");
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

const initialState = await evaluate("({ expanded, folded, width: innerWidth, height: innerHeight })");
let captureState = null;
try {
  if (initialState.folded) {
    await evaluate("setFolded(false)");
    await new Promise((resolve) => setTimeout(resolve, 360));
  }
  if (!initialState.expanded || initialState.folded) {
    await evaluate("setExpanded(true)");
    await new Promise((resolve) => setTimeout(resolve, 420));
  }
  captureState = await evaluate(`(() => {
    const stats = document.querySelector(".stats-card");
    const statsRect = stats?.getBoundingClientRect() ?? null;
    const measured = stats
      ? Array.from(stats.querySelectorAll(".card-title-row, .diff-row, .live-model-row, .rate-item"))
          .map((element) => {
            const rect = element.getBoundingClientRect();
            return {
              className: element.className,
              left: Math.round(rect.left),
              right: Math.round(rect.right),
              inside: Boolean(statsRect && rect.left >= statsRect.left - 1 && rect.right <= statsRect.right + 1),
            };
          })
      : [];
    const activeModes = new Set(["thinking", "working", "waiting"]);
    const activeOnly = snapshot.sessions.every((session) => {
      if (activeModes.has(session.mode) || session.attention) return true;
      return snapshot.sessions.some((child) =>
        (activeModes.has(child.mode) || child.attention) && child.parentThreadId === session.threadId);
    });
    return {
      expanded,
      folded,
      width: innerWidth,
      height: innerHeight,
      sessionTitles: Array.from(document.querySelectorAll(".session-row strong"), (node) => node.textContent ?? ""),
      sessionTitleWidths: Array.from(document.querySelectorAll(".session-row strong"), (node) => ({
        text: node.textContent ?? "",
        clientWidth: node.clientWidth,
        scrollWidth: node.scrollWidth,
        noOverflow: node.scrollWidth <= node.clientWidth + 1,
      })),
      sessionActivities: Array.from(document.querySelectorAll(".session-row .session-copy > span"), (node) => node.textContent ?? ""),
      activeOnly,
      stats: stats ? {
        clientWidth: stats.clientWidth,
        scrollWidth: stats.scrollWidth,
        noHorizontalOverflow: stats.scrollWidth <= stats.clientWidth + 1 && measured.every((entry) => entry.inside),
        measured,
      } : null,
    };
  })()`);

  const capture = await send("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    captureBeyondViewport: false,
  });
  await writeFile(outputPath, Buffer.from(capture.data, "base64"));
} finally {
  if (!initialState.expanded || restoreCollapsed || initialState.folded) {
    await evaluate("setExpanded(false)");
    await new Promise((resolve) => setTimeout(resolve, 360));
  }
  if (initialState.folded) {
    await evaluate("setFolded(true)");
    await new Promise((resolve) => setTimeout(resolve, 360));
  }
}

socket.close();
const layoutPassed = Boolean(
  captureState?.activeOnly &&
  captureState?.sessionTitles?.length &&
  captureState.sessionTitles.every((title) => title && title !== "작업 완료") &&
  captureState?.sessionTitleWidths?.every((title) => title.noOverflow) &&
  captureState?.stats?.noHorizontalOverflow,
);
console.log(JSON.stringify({ outputPath, initialState, captureState, layoutPassed }, null, 2));
if (assertActiveLayout && !layoutPassed) process.exitCode = 1;
