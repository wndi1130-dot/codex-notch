const port = Number(process.argv[2] ?? 9223);
const requestedThreadId = process.argv[3] ?? null;
const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
const target = targets.find((candidate) => candidate.title === "Codex Notch");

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

const result = await evaluate(`(async () => {
  const initial = { expanded, folded, selectedSessionId };
  let observed = null;
  try {
    if (folded) {
      await setFolded(false);
      await new Promise((resolve) => setTimeout(resolve, 360));
    }
    const requested = ${JSON.stringify(requestedThreadId)};
    if (requested && snapshot.sessions.some((session) => session.threadId === requested)) {
      selectedSessionId = requested;
    }
    if (!expanded) {
      await setExpanded(true);
      await new Promise((resolve) => setTimeout(resolve, 420));
    }
    render();
    await new Promise((resolve) => setTimeout(resolve, 80));
    // A live push can land during that wait and leave the DOM one render behind
    // the snapshot it is about to be compared against, so redraw synchronously and
    // read both without yielding in between.
    render();
    const session = currentDisplaySession();
    observed = {
      vendor: snapshot.vendor,
      contextUsed: session?.contextUsed ?? null,
      threadId: session?.threadId ?? null,
      sourceModel: session?.model ?? null,
      sourceEffort: session?.effort ?? null,
      sourceDiff: session?.diff ?? null,
      modelText: document.querySelector("#current-model")?.textContent ?? "",
      diff: {
        added: Number(document.querySelector("#diff-added")?.textContent ?? NaN),
        removed: Number(document.querySelector("#diff-removed")?.textContent ?? NaN),
        files: Number(document.querySelector("#diff-files")?.textContent ?? NaN),
      },
      rates: Array.from(document.querySelectorAll(".rate-item")).map((item) =>
        Array.from(item.querySelectorAll(":scope > span")).map((entry) => entry.textContent ?? "")),
      ringTitle: document.querySelector("#limit-ring")?.title ?? "",
    };
  } finally {
    selectedSessionId = initial.selectedSessionId;
    if (!initial.expanded && expanded) {
      await setExpanded(false);
      await new Promise((resolve) => setTimeout(resolve, 360));
    }
    if (initial.folded && !folded) {
      await setFolded(true);
      await new Promise((resolve) => setTimeout(resolve, 360));
    }
    render();
  }
  return observed;
})()`);

socket.close();

const normalize = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9.]+/g, "");
const modelMatches =
  Boolean(result.sourceModel) && normalize(result.modelText).includes(normalize(result.sourceModel));
const effortMatches =
  !result.sourceEffort || result.modelText.includes(String(result.sourceEffort).toUpperCase());
const diffMatches =
  result.sourceDiff &&
  result.diff.added === result.sourceDiff.added &&
  result.diff.removed === result.sourceDiff.removed &&
  result.diff.files === result.sourceDiff.files;
// The gauge can now be drawing one of two different figures: a published quota,
// or — when no quota has landed — how much of the context window is left. Which
// one is a live decision, so the check is that the ring names the same quantity
// the rate list is showing, and admits it when it knows neither.
const rateLabels = result.rates.map(([label]) => label);
const activityRateVisible = rateLabels.some(
  (label) => label === "주간 활동량" || label === "세션 활동량",
);
const honestRateState = result.ringTitle.startsWith("컨텍스트")
  ? result.contextUsed === null
    ? result.ringTitle.includes("확인 중")
    : result.ringTitle.includes("남음")
  : activityRateVisible
    ? result.ringTitle.includes("활동량") && result.ringTitle.includes("남음")
    : result.ringTitle.includes("사용량 정보 대기 중");
const passed = modelMatches && effortMatches && diffMatches && honestRateState;

console.log(JSON.stringify({
  passed,
  modelMatches,
  effortMatches,
  diffMatches,
  rateLabels,
  activityRateVisible,
  honestRateState,
  ...result,
}, null, 2));
if (!passed) process.exitCode = 1;
