// Measures what an idle notch actually costs. The redesign claims a quiet notch
// sends no IPC and does no per-second work, and this is the number behind that
// claim: it attaches to an already-running debug port, watches for a while, and
// reports the renderer's own state pushes, renders, animation frames, heap growth
// and main-thread task time. Starting the app is not this script's job.
//
//   node scripts/measure-idle.mjs [port] [seconds]
const port = Number(process.argv[2] ?? 9223);
const seconds = Number(process.argv[3] ?? 60);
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

function metricMap(metrics) {
  return Object.fromEntries(metrics.map((entry) => [entry.name, entry.value]));
}

// The probes are all passive. Counting frames with a rAF loop of our own would
// force the compositor to keep producing them, so instead the app's own
// requestAnimationFrame is wrapped and counted when its callback actually runs.
const installProbe = `(() => {
  const probe = {
    startedAt: Date.now(),
    stateEvents: 0,
    renderCalls: 0,
    frameCallbacks: 0,
    savedRender: render,
    savedRequestFrame: window.requestAnimationFrame.bind(window)
  };
  probe.heapStart = performance.memory?.usedJSHeapSize ?? null;
  probe.unsubscribe = window.codexNotch.onState(() => { probe.stateEvents += 1; });
  render = () => { probe.renderCalls += 1; probe.savedRender(); };
  window.requestAnimationFrame = (callback) => probe.savedRequestFrame((time) => {
    probe.frameCallbacks += 1;
    callback(time);
  });
  window.__idleProbe = probe;
  return {
    heapStart: probe.heapStart,
    folded,
    expanded,
    vendor: snapshot.vendor,
    focused: state.focused,
    mode: snapshot.mode,
    sessions: snapshot.sessions.map((session) => session.mode)
  };
})()`;

const readProbe = `(() => {
  const probe = window.__idleProbe;
  if (!probe) throw new Error("idle probe was not installed");
  render = probe.savedRender;
  window.requestAnimationFrame = probe.savedRequestFrame;
  probe.unsubscribe();
  delete window.__idleProbe;
  return {
    elapsedMs: Date.now() - probe.startedAt,
    stateEvents: probe.stateEvents,
    renderCalls: probe.renderCalls,
    frameCallbacks: probe.frameCallbacks,
    heapStart: probe.heapStart,
    heapEnd: performance.memory?.usedJSHeapSize ?? null,
    mode: snapshot.mode,
    sessions: snapshot.sessions.map((session) => session.mode)
  };
})()`;

await send("Performance.enable");
const before = metricMap((await send("Performance.getMetrics")).metrics);
// performance.memory is deliberately quantised in the page, so the precise figure
// is read over CDP and the page-visible one is kept alongside it.
const heapBefore = (await send("Runtime.getHeapUsage")).usedSize ?? null;
const start = await evaluate(installProbe);
await new Promise((resolve) => setTimeout(resolve, Math.max(0, seconds) * 1000));
const after = metricMap((await send("Performance.getMetrics")).metrics);
const heapAfter = (await send("Runtime.getHeapUsage")).usedSize ?? null;
const observed = await evaluate(readProbe);
await send("Performance.disable");
socket.close();

const delta = (name) => {
  if (typeof before[name] !== "number" || typeof after[name] !== "number") return null;
  return after[name] - before[name];
};
const round = (value, digits = 1) => (value === null ? null : Number(value.toFixed(digits)));
const activeModes = new Set(["thinking", "working", "waiting"]);
const wasIdle =
  !activeModes.has(start.mode) &&
  !activeModes.has(observed.mode) &&
  !start.sessions.some((mode) => activeModes.has(mode)) &&
  !observed.sessions.some((mode) => activeModes.has(mode));

const report = {
  port,
  requestedSeconds: seconds,
  observedSeconds: round(observed.elapsedMs / 1000, 2),
  // An active session is supposed to push state, so a run taken while the notch
  // was working measures something else entirely.
  idleWindow: wasIdle,
  view: { folded: start.folded, expanded: start.expanded, vendor: start.vendor, focused: start.focused },
  mode: { start: start.mode, end: observed.mode },
  ipc: { stateEvents: observed.stateEvents },
  renderer: { renderCalls: observed.renderCalls, animationFrameCallbacks: observed.frameCallbacks },
  heap: {
    startBytes: heapBefore,
    endBytes: heapAfter,
    growthBytes: heapBefore !== null && heapAfter !== null ? heapAfter - heapBefore : null,
    // Quantised by the page, kept for the record the brief asked for.
    pageReportedStartBytes: observed.heapStart,
    pageReportedEndBytes: observed.heapEnd
  },
  mainThreadMs: {
    task: round(delta("TaskDuration") === null ? null : delta("TaskDuration") * 1000),
    script: round(delta("ScriptDuration") === null ? null : delta("ScriptDuration") * 1000),
    layout: round(delta("LayoutDuration") === null ? null : delta("LayoutDuration") * 1000),
    recalcStyle: round(delta("RecalcStyleDuration") === null ? null : delta("RecalcStyleDuration") * 1000),
    // Reported separately because it is this script's own CDP traffic, not the app's.
    devToolsCommands: round(delta("DevToolsCommandDuration") === null ? null : delta("DevToolsCommandDuration") * 1000)
  },
  counts: { layout: delta("LayoutCount"), recalcStyle: delta("RecalcStyleCount") }
};

const heapMb = report.heap.growthBytes === null ? "—" : `${(report.heap.growthBytes / 1_048_576).toFixed(2)}MB`;
const taskMs = report.mainThreadMs.task === null ? "—" : `${report.mainThreadMs.task}ms`;
const devToolsMs = report.mainThreadMs.devToolsCommands === null ? "—" : `${report.mainThreadMs.devToolsCommands}ms`;
const summary =
  `유휴 ${report.observedSeconds}초${wasIdle ? "" : " (경고: 관측 중 활성 세션 있음)"} · ` +
  `notch:state ${report.ipc.stateEvents}회 · render ${report.renderer.renderCalls}회 · ` +
  `애니메이션 프레임 ${report.renderer.animationFrameCallbacks}회 · ` +
  `메인스레드 태스크 ${taskMs}(그중 CDP ${devToolsMs}) · 힙 증가 ${heapMb}`;

console.log(JSON.stringify(report, null, 2));
console.log(summary);
