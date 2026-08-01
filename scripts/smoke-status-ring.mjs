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

const report = await evaluate(`(async () => {
  const originalMode = document.body.dataset.mode;
  const originalAttention = document.body.dataset.attention;
  const savedSnapshot = structuredClone(snapshot);
  const savedRender = render;
  const savedRandom = Math.random;
  const ring = document.querySelector(".limit-ring");
  const inner = document.querySelector(".ring-inner");
  const liquid = document.querySelector(".limit-liquid");
  const hand = document.querySelector(".ring-hand");
  const value = document.querySelector("#limit-value");
  const phase = document.querySelector(".phase");
  const brand = document.querySelector(".brand");
  const savedLiquidTransition = liquid.style.transition;
  const savedValueTransition = value.style.transition;
  let pinnedSnapshot = savedSnapshot;
  const randomValues = [0, 0.25, 0.5, 0.75];
  let randomIndex = 0;

  liquid.style.transition = "none";
  value.style.transition = "none";
  Math.random = () => randomValues[randomIndex++ % randomValues.length];
  window.clearTimeout(liquidSloshTimer);
  liquidSloshTimer = 0;
  liquidMotionSessionCount = 0;
  lastLiquidWavePattern = 0;
  ring.classList.remove("liquid-sloshing", "show-usage-value");
  delete ring.dataset.wave;

  render = () => {
    snapshot = pinnedSnapshot;
    savedRender();
  };

  const readMode = async (mode, attention = "none") => {
    document.body.dataset.mode = mode;
    document.body.dataset.attention = attention;
    await new Promise((resolve) => setTimeout(resolve, 420));
    const bodyStyle = getComputedStyle(document.body);
    return {
      statusColor: bodyStyle.getPropertyValue("--status-color").trim(),
      centerColor: bodyStyle.getPropertyValue("--center-signal").trim(),
      arcBackground: getComputedStyle(ring, "::before").backgroundImage,
      arcOpacity: getComputedStyle(ring, "::before").opacity,
      brandColor: getComputedStyle(brand, "::before").backgroundColor,
      handColor: getComputedStyle(hand).backgroundColor,
      ringAnimation: getComputedStyle(ring, "::before").animationName,
      handAnimation: getComputedStyle(hand).animationName,
      phaseColor: getComputedStyle(phase).color
    };
  };

  const readUsage = async (remaining) => {
    pinnedSnapshot = {
      ...savedSnapshot,
      primarySessionId: null,
      mode: "idle",
      attention: null,
      sessions: [],
      rateLimits: [{
        id: "codex:primary",
        label: "Codex · weekly",
        usedPercent: 100 - remaining,
        remainingPercent: remaining,
        resetsAt: Date.now() + 3_600_000,
        windowMinutes: 10_080
      }]
    };
    snapshot = pinnedSnapshot;
    render();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const liquidAnimation = getComputedStyle(liquid).animationName;
    const wave = ring.dataset.wave ?? "";
    ring.classList.remove("liquid-sloshing");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const innerRect = inner.getBoundingClientRect();
    const liquidRect = liquid.getBoundingClientRect();
    const visibleTop = Math.max(innerRect.top, liquidRect.top);
    const visibleBottom = Math.min(innerRect.bottom, liquidRect.bottom);
    const visibleHeight = Math.max(0, visibleBottom - visibleTop);
    return {
      value: value.textContent,
      progress: ring.style.getPropertyValue("--usage-progress").trim(),
      level: ring.style.getPropertyValue("--liquid-level").trim(),
      visualLevel: Math.round((visibleHeight / innerRect.height) * 100),
      band: ring.dataset.usageBand,
      wave,
      liquidAnimation,
      liquidBackground: getComputedStyle(liquid).backgroundImage,
      hasRate: ring.dataset.hasRate,
      valueZIndex: getComputedStyle(value).zIndex,
      liquidZIndex: getComputedStyle(liquid).zIndex,
      handZIndex: getComputedStyle(hand).zIndex
    };
  };

  const usage = {
    full: await readUsage(100),
    high: await readUsage(75),
    medium: await readUsage(50),
    low: await readUsage(15),
    critical: await readUsage(5)
  };

  render = () => {};

  const readMotionState = () => {
    const liquidStyle = getComputedStyle(liquid);
    return {
      activeSessions: ring.dataset.activeSessions,
      motion: ring.dataset.liquidMotion,
      intensity: ring.dataset.liquidIntensity ?? "",
      wave: ring.dataset.wave ?? "",
      classActive: ring.classList.contains("liquid-sloshing"),
      timerActive: liquidSloshTimer > 0,
      duration: ring.style.getPropertyValue("--liquid-slosh-duration").trim(),
      x: ring.style.getPropertyValue("--slosh-x").trim(),
      y: ring.style.getPropertyValue("--slosh-y").trim(),
      tilt: ring.style.getPropertyValue("--slosh-tilt").trim(),
      animationName: liquidStyle.animationName,
      animationState: liquidStyle.animationPlayState,
      transform: liquidStyle.transform
    };
  };

  updateLiquidMotion(0);
  const idleBefore = readMotionState();
  updateLiquidMotion(1);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const oneStarted = readMotionState();
  await new Promise((resolve) => setTimeout(resolve, 260));
  const oneMoving = readMotionState();
  await new Promise((resolve) => setTimeout(resolve, liquidMotionProfile(1).durationMs - 180));
  const oneContinued = readMotionState();
  updateLiquidMotion(2);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const twoActive = readMotionState();
  updateLiquidMotion(4);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const fourActive = readMotionState();
  updateLiquidMotion(0);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const idleAfter = readMotionState();
  const motion = { idleBefore, oneStarted, oneMoving, oneContinued, twoActive, fourActive, idleAfter };

  ring.classList.remove("show-usage-value");
  const restingOpacity = getComputedStyle(value).opacity;
  ring.classList.add("show-usage-value");
  const hoverOpacity = getComputedStyle(value).opacity;
  const hover = {
    value: value.textContent,
    restingOpacity,
    hoverOpacity,
    pointerEvents: getComputedStyle(ring).pointerEvents
  };
  ring.classList.remove("show-usage-value");

  const states = {
    working: await readMode("working"),
    complete: await readMode("complete"),
    waiting: await readMode("waiting", "question"),
    error: await readMode("error")
  };

  window.clearTimeout(liquidSloshTimer);
  liquidSloshTimer = 0;
  liquidMotionSessionCount = 0;
  lastLiquidWavePattern = 0;
  Math.random = savedRandom;
  liquid.style.transition = savedLiquidTransition;
  value.style.transition = savedValueTransition;
  ring.classList.remove("liquid-sloshing", "show-usage-value");
  delete ring.dataset.wave;
  document.body.dataset.mode = originalMode;
  document.body.dataset.attention = originalAttention;
  pinnedSnapshot = savedSnapshot;
  render = savedRender;
  snapshot = savedSnapshot;
  render();
  return { usage, hover, motion, states };
})()`);

socket.close();

const waves = [
  report.motion.oneStarted.wave,
  report.motion.oneContinued.wave,
  report.motion.twoActive.wave,
  report.motion.fourActive.wave,
];

const passed =
  report.usage.full.value === "100%" &&
  report.usage.full.progress === "100%" &&
  report.usage.full.level === "100%" &&
  report.usage.full.visualLevel === 100 &&
  report.usage.full.band === "high" &&
  report.usage.full.wave === "" &&
  report.usage.full.liquidAnimation === "none" &&
  report.usage.high.level === "75%" &&
  report.usage.high.visualLevel === 75 &&
  report.usage.high.wave === "" &&
  report.usage.high.liquidAnimation === "none" &&
  report.usage.medium.level === "50%" &&
  report.usage.medium.visualLevel === 50 &&
  report.usage.medium.band === "medium" &&
  report.usage.medium.wave === "" &&
  report.usage.medium.liquidAnimation === "none" &&
  report.usage.low.level === "15%" &&
  report.usage.low.visualLevel === 15 &&
  report.usage.low.band === "low" &&
  report.usage.low.wave === "" &&
  report.usage.low.liquidAnimation === "none" &&
  report.usage.critical.level === "5%" &&
  report.usage.critical.visualLevel === 5 &&
  report.usage.critical.band === "critical" &&
  report.usage.critical.wave === "" &&
  report.usage.critical.liquidAnimation === "none" &&
  new Set(waves).size === 4 &&
  report.motion.idleBefore.motion === "idle" &&
  report.motion.idleBefore.classActive === false &&
  report.motion.idleBefore.timerActive === false &&
  report.motion.idleBefore.animationName === "none" &&
  report.motion.oneStarted.activeSessions === "1" &&
  report.motion.oneStarted.motion === "active" &&
  report.motion.oneStarted.intensity === "1" &&
  report.motion.oneStarted.wave === "1" &&
  report.motion.oneStarted.classActive === true &&
  report.motion.oneStarted.timerActive === true &&
  report.motion.oneStarted.duration === "1600ms" &&
  report.motion.oneStarted.x === "1.8px" &&
  report.motion.oneStarted.tilt === "3deg" &&
  report.motion.oneStarted.animationName === "liquid-slosh-1" &&
  report.motion.oneStarted.animationState === "running" &&
  report.motion.oneMoving.transform !== "none" &&
  report.motion.oneMoving.transform !== "matrix(1, 0, 0, 1, 0, 0)" &&
  report.motion.oneContinued.wave === "2" &&
  report.motion.oneContinued.classActive === true &&
  report.motion.oneContinued.timerActive === true &&
  report.motion.oneContinued.animationName === "liquid-slosh-2" &&
  report.motion.twoActive.activeSessions === "2" &&
  report.motion.twoActive.intensity === "2" &&
  report.motion.twoActive.wave === "3" &&
  report.motion.twoActive.duration === "1460ms" &&
  report.motion.twoActive.x === "2.25px" &&
  report.motion.twoActive.tilt === "3.65deg" &&
  report.motion.twoActive.animationName === "liquid-slosh-3" &&
  report.motion.fourActive.activeSessions === "4" &&
  report.motion.fourActive.intensity === "4" &&
  report.motion.fourActive.wave === "4" &&
  report.motion.fourActive.duration === "1180ms" &&
  report.motion.fourActive.x === "3.15px" &&
  report.motion.fourActive.tilt === "4.95deg" &&
  report.motion.fourActive.animationName === "liquid-slosh-4" &&
  report.motion.idleAfter.motion === "idle" &&
  report.motion.idleAfter.classActive === false &&
  report.motion.idleAfter.timerActive === false &&
  report.motion.idleAfter.animationName === "none" &&
  report.usage.full.liquidBackground.includes("145, 171, 197") &&
  report.usage.medium.liquidBackground.includes("95, 203, 187") &&
  report.usage.low.liquidBackground.includes("255, 179, 64") &&
  report.usage.critical.liquidBackground.includes("255, 93, 115") &&
  report.usage.full.hasRate === "true" &&
  report.usage.full.valueZIndex === "4" &&
  report.usage.full.liquidZIndex === "0" &&
  report.usage.full.handZIndex === "2" &&
  report.hover.value === "5%" &&
  report.hover.restingOpacity === "0" &&
  report.hover.hoverOpacity === "1" &&
  report.hover.pointerEvents === "auto" &&
  report.states.working.statusColor === "#64a8ff" &&
  report.states.working.brandColor === "rgb(100, 168, 255)" &&
  report.states.working.handColor === "rgb(100, 168, 255)" &&
  report.states.working.arcBackground.includes("rgb(100, 168, 255)") &&
  report.states.working.arcOpacity === "0.82" &&
  report.states.working.handAnimation === "session-hand-spin" &&
  report.states.working.phaseColor === "rgb(100, 168, 255)" &&
  report.states.complete.statusColor === "#66e58e" &&
  report.states.complete.brandColor === "rgb(102, 229, 142)" &&
  report.states.complete.handColor === "rgb(102, 229, 142)" &&
  report.states.complete.arcBackground.includes("rgb(102, 229, 142)") &&
  report.states.complete.handAnimation === "session-hand-once" &&
  report.states.complete.phaseColor === "rgb(102, 229, 142)" &&
  report.states.waiting.statusColor === "#ffd15c" &&
  report.states.waiting.centerColor === "#64d2ff" &&
  report.states.waiting.brandColor === "rgb(100, 210, 255)" &&
  report.states.waiting.handColor === "rgb(100, 210, 255)" &&
  report.states.waiting.arcBackground.includes("rgb(100, 210, 255)") &&
  report.states.waiting.handAnimation === "session-hand-spin" &&
  report.states.waiting.phaseColor === "rgb(100, 210, 255)" &&
  report.states.error.statusColor === "#ff5b68" &&
  report.states.error.brandColor === "rgb(255, 91, 104)" &&
  report.states.error.handColor === "rgb(255, 91, 104)" &&
  report.states.error.arcBackground.includes("rgb(255, 91, 104)") &&
  report.states.error.handAnimation === "none" &&
  report.states.error.phaseColor === "rgb(255, 91, 104)";

console.log(JSON.stringify({ passed, report }, null, 2));
if (!passed) process.exitCode = 1;
