// The gauge is an SVG liquid engine now, so the old CSS ring (rotating hand, slosh
// keyframes, stacked layers) must stay gone while the engine itself redraws its
// path, tweens it through `transition: d`, and goes quiet when nothing is running.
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
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}

const report = await evaluate(`(async () => {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const savedFolded = folded;
  try {
    if (folded) { await setFolded(false); await pause(380); }
    const gauge = document.querySelector(".liquid-gauge");
    const front = gauge.querySelector(".liquid-wave-front");
    const tilt = gauge.querySelector(".liquid-tilt");
    const animations = [...gauge.querySelectorAll("*")].map((node) => getComputedStyle(node).animationName);
    // Level moves are synchronous, so no render can interleave and reset them.
    limitGauge.setActive(true);
    limitGauge.setLevel(0.2);
    const lowPath = front.getAttribute("d") ?? "";
    limitGauge.setLevel(0.9);
    const highPath = front.getAttribute("d") ?? "";
    const activeTilt = getComputedStyle(tilt).animationName;
    limitGauge.setActive(false);
    const calm = { flagged: gauge.classList.contains("is-calm"), tilt: getComputedStyle(tilt).animationName };
    await setFolded(true);
    await pause(420);
    const whenFolded = { flagged: gauge.classList.contains("is-calm"), tilt: getComputedStyle(tilt).animationName };
    return {
      removed: {
        ringHand: document.querySelectorAll(".ring-hand").length,
        ringInner: document.querySelectorAll(".ring-inner").length,
        limitLiquid: document.querySelectorAll(".limit-liquid").length,
        sloshing: document.querySelectorAll(".liquid-sloshing, [data-wave]").length,
        sloshDuration: document.querySelector("#limit-ring").style.getPropertyValue("--liquid-slosh-duration"),
        sloshAnimations: animations.filter((name) => /slosh|hand/iu.test(name)).length
      },
      lowPath, highPath, activeTilt, calm, whenFolded,
      sameCommands: (lowPath.match(/[A-Z]/gu) ?? []).join("") === (highPath.match(/[A-Z]/gu) ?? []).join(""),
      transitionProperty: getComputedStyle(front).transitionProperty
    };
  } finally {
    if (!savedFolded && folded) { await setFolded(false); await pause(380); }
    if (savedFolded && !folded) { await setFolded(true); await pause(380); }
    render();
  }
})()`);

socket.close();

// Every entry of `removed` is a count that must be zero or an unset custom property.
const removedGone = Object.values(report.removed).every((value) => value === 0 || value === "");
const levelRedraws =
  report.lowPath.length > 0 && report.highPath.length > 0 && report.lowPath !== report.highPath &&
  // Chromium only interpolates `d` between paths that share their command structure.
  report.sameCommands === true && report.transitionProperty.includes("d");
const goesQuiet =
  report.activeTilt === "liquid-tilt" &&
  report.calm.flagged === true && report.calm.tilt === "none" &&
  report.whenFolded.flagged === true && report.whenFolded.tilt === "none";
const passed = removedGone && levelRedraws && goesQuiet;
const trimmed ={ ...report, lowPath: report.lowPath.slice(0, 40), highPath: report.highPath.slice(0, 40) };
console.log(JSON.stringify({ passed, removedGone, levelRedraws, goesQuiet, report: trimmed }, null, 2));
if (!passed) process.exitCode = 1;
