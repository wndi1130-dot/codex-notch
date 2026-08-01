import { writeFile } from "node:fs/promises";
import path from "node:path";

const port = Number(process.argv[2] ?? 9223);
const holdFoldedMs = Math.max(0, Number(process.argv[3] ?? 0));
const capturePath = process.argv[4] ? path.resolve(process.argv[4]) : null;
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
    includeCommandLineAPI: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}

const readState = `({
  width: window.innerWidth,
  height: window.innerHeight,
  expanded: document.body.classList.contains("expanded"),
  folded: document.body.classList.contains("folded"),
  label: document.querySelector("#fold-toggle")?.ariaLabel
})`;

let before = await evaluate(readState);
if (before.folded) {
  await evaluate(`(async () => {
    document.querySelector("#fold-toggle").click();
    await new Promise((resolve) => setTimeout(resolve, 480));
  })()`);
  before = await evaluate(readState);
}
if (before.expanded) {
  await evaluate(`(async () => {
    await setExpanded(false);
    await new Promise((resolve) => setTimeout(resolve, 360));
  })()`);
  before = await evaluate(readState);
}
const diagnostics = await evaluate(`(() => {
  const button = document.querySelector("#fold-toggle");
  return {
    readyState: document.readyState,
    bodyClass: document.body.className,
    buttonFound: Boolean(button),
    buttonDisabled: button?.disabled,
    clickListeners: button ? (getEventListeners(button).click?.length ?? 0) : 0,
    setFoldedType: typeof setFolded,
    apiKeys: Object.keys(window.codexNotch ?? {})
  };
})()`);
const foldResult = await evaluate(`(async () => {
  document.querySelector("#fold-toggle").click();
  await new Promise((resolve) => setTimeout(resolve, 90));
  const motion = {
    bodyClass: document.body.className,
    animationName: getComputedStyle(document.querySelector(".notch")).animationName,
    buttonDisabled: document.querySelector("#fold-toggle").disabled
  };
  await new Promise((resolve) => setTimeout(resolve, 390));
  return { motion, state: ${readState} };
})()`);
if (capturePath) {
  const capture = await send("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    captureBeyondViewport: false,
  });
  await writeFile(capturePath, Buffer.from(capture.data, "base64"));
}
if (holdFoldedMs > 0) {
  console.log(JSON.stringify({ phase: "folded", state: foldResult.state }));
  await new Promise((resolve) => setTimeout(resolve, holdFoldedMs));
}
const unfoldResult = await evaluate(`(async () => {
  document.querySelector("#fold-toggle").click();
  await new Promise((resolve) => setTimeout(resolve, 90));
  const motion = {
    bodyClass: document.body.className,
    animationName: getComputedStyle(document.querySelector(".notch")).animationName,
    buttonDisabled: document.querySelector("#fold-toggle").disabled
  };
  await new Promise((resolve) => setTimeout(resolve, 390));
  return { motion, state: ${readState} };
})()`);

const afterFold = foldResult.state;
const afterUnfold = unfoldResult.state;

socket.close();

const passed =
  before.width >= 500 &&
  before.width <= 610 &&
  before.height >= 90 &&
  before.height <= 92 &&
  before.folded === false &&
  foldResult.motion.bodyClass.includes("folding-out") &&
  foldResult.motion.animationName === "notch-fold-up" &&
  foldResult.motion.buttonDisabled === true &&
  afterFold.width >= 56 &&
  afterFold.width <= 57 &&
  afterFold.height >= 38 &&
  afterFold.height <= 39 &&
  afterFold.folded === true &&
  afterFold.label === "노치 펼치기" &&
  unfoldResult.motion.bodyClass.includes("folding-in") &&
  unfoldResult.motion.animationName === "notch-fold-down" &&
  unfoldResult.motion.buttonDisabled === true &&
  Math.abs(afterUnfold.width - before.width) <= 1 &&
  afterUnfold.height >= 90 &&
  afterUnfold.height <= 92 &&
  afterUnfold.folded === false &&
  afterUnfold.label === "노치 숨기기";

console.log(JSON.stringify({
  passed,
  capturePath,
  diagnostics,
  before,
  foldMotion: foldResult.motion,
  afterFold,
  unfoldMotion: unfoldResult.motion,
  afterUnfold,
}, null, 2));
if (!passed) process.exitCode = 1;
