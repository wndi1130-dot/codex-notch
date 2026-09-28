const EMPTY_SNAPSHOT: NotchSnapshot = {
  vendor: "codex",
  present: false,
  connected: false,
  primarySessionId: null,
  mode: "idle",
  phase: "준비됨",
  detail: "Codex 작업을 기다리는 중",
  elapsedMs: 0,
  attention: null,
  sessions: [],
  artifacts: [],
  rateLimits: [],
  usage: [],
  updatedAt: 0,
};

const elements = {
  sessionsToggle: document.querySelector<HTMLButtonElement>("#sessions-toggle")!,
  activityToggle: document.querySelector<HTMLElement>("#activity-toggle")!,
  foldToggle: document.querySelector<HTMLButtonElement>("#fold-toggle")!,
  sessionCount: document.querySelector<HTMLElement>("#session-count")!,
  statusCore: document.querySelector<HTMLElement>("#status-core")!,
  modelToggle: document.querySelector<HTMLButtonElement>("#model-toggle")!,
  modelPopover: document.querySelector<HTMLElement>("#model-popover")!,
  modelPrev: document.querySelector<HTMLButtonElement>("#model-prev")!,
  modelValue: document.querySelector<HTMLElement>("#model-value")!,
  modelNext: document.querySelector<HTMLButtonElement>("#model-next")!,
  effortPrev: document.querySelector<HTMLButtonElement>("#effort-prev")!,
  effortValue: document.querySelector<HTMLElement>("#effort-value")!,
  effortNext: document.querySelector<HTMLButtonElement>("#effort-next")!,
  attentionChip: document.querySelector<HTMLElement>("#attention-chip")!,
  phase: document.querySelector<HTMLElement>("#phase")!,
  stallNote: document.querySelector<HTMLElement>("#stall-note")!,
  compactPlan: document.querySelector<HTMLElement>("#compact-plan")!,
  compactPlanValue: document.querySelector<HTMLElement>("#compact-plan-value")!,
  compactDiff: document.querySelector<HTMLElement>("#compact-diff")!,
  compactAdded: document.querySelector<HTMLElement>("#compact-added")!,
  compactRemoved: document.querySelector<HTMLElement>("#compact-removed")!,
  elapsed: document.querySelector<HTMLElement>("#elapsed")!,
  compactLine: document.querySelector<HTMLElement>("#compact-line")!,
  detail: document.querySelector<HTMLElement>("#detail")!,
  limitRing: document.querySelector<HTMLElement>("#limit-ring")!,
  limitValue: document.querySelector<HTMLElement>("#limit-value")!,
  connectionState: document.querySelector<HTMLElement>("#connection-state")!,
  agentHub: document.querySelector<HTMLElement>("#agent-hub")!,
  brand: document.querySelector<HTMLElement>(".brand")!,
  barProgress: document.querySelector<HTMLElement>("#bar-progress-fill")!,
  footerNote: document.querySelector<HTMLElement>("#footer-note")!,
  subagentCard: document.querySelector<HTMLElement>("#subagent-card")!,
  subagentSummary: document.querySelector<HTMLElement>("#subagent-summary")!,
  subagentList: document.querySelector<HTMLElement>("#subagent-list")!,
  usageCard: document.querySelector<HTMLElement>("#usage-card")!,
  usageSummary: document.querySelector<HTMLElement>("#usage-summary")!,
  usageList: document.querySelector<HTMLElement>("#usage-list")!,
  sessionsList: document.querySelector<HTMLElement>("#sessions-list")!,
  reasoningDetail: document.querySelector<HTMLElement>("#reasoning-detail")!,
  currentWorkLabel: document.querySelector<HTMLElement>("#current-work-label")!,
  activityGrid: document.querySelector<HTMLElement>("#activity-grid")!,
  planProgress: document.querySelector<HTMLElement>("#plan-progress")!,
  planList: document.querySelector<HTMLElement>("#plan-list")!,
  diffAdded: document.querySelector<HTMLElement>("#diff-added")!,
  diffRemoved: document.querySelector<HTMLElement>("#diff-removed")!,
  diffFiles: document.querySelector<HTMLElement>("#diff-files")!,
  currentModel: document.querySelector<HTMLElement>("#current-model")!,
  rateList: document.querySelector<HTMLElement>("#rate-list")!,
  artifactsCard: document.querySelector<HTMLElement>("#artifacts-card")!,
  artifactsCount: document.querySelector<HTMLElement>("#artifacts-count")!,
  artifactsStatus: document.querySelector<HTMLElement>("#artifacts-status")!,
  artifactsList: document.querySelector<HTMLElement>("#artifacts-list")!,
  instructionForm: document.querySelector<HTMLFormElement>("#instruction-form")!,
  instructionInput: document.querySelector<HTMLInputElement>("#instruction-input")!,
  instructionSend: document.querySelector<HTMLButtonElement>("#instruction-send")!,
  instructionStatus: document.querySelector<HTMLElement>("#instruction-status")!,
  controlSummary: document.querySelector<HTMLElement>("#control-summary")!,
  quitButton: document.querySelector<HTMLButtonElement>("#quit-button")!,
  liveRegion: document.querySelector<HTMLElement>("#live-region")!,
  alertRegion: document.querySelector<HTMLElement>("#alert-region")!,
};

const SESSION_COLORS: Record<SessionProgress["mode"], string> = {
  idle: "#708090",
  thinking: "#65df70",
  working: "#53b8ff",
  waiting: "#ffb340",
  complete: "#7ceaa1",
  error: "#ff5d73",
};

/**
 * The only English the renderer rewrites. Every key is a fixed identifier — a
 * session state or a tool name the store humanized — never prose, so the Korean
 * on the right can be trusted. Anything absent here keeps the agent's own words.
 */
const PHASE_LABELS: Record<string, string> = {
  ready: "준비됨",
  thinking: "생각 중",
  working: "작업 중",
  waiting: "대기 중",
  complete: "완료",
  stopped: "중단됨",
  exec: "명령 실행",
  "exec command": "명령 실행",
  shell: "명령 실행",
  "local shell": "명령 실행",
  "apply patch": "파일 수정",
  "update plan": "계획 갱신",
  "view image": "이미지 확인",
  "write stdin": "명령 입력",
  "request user input": "사용자 응답 대기",
  "web run": "웹 작업",
  "web search": "웹 검색",
  wait: "대기 중",
};

const SYSTEM_TEXT_LABELS: Record<string, string> = {
  "Waiting for Codex activity": "작업을 기다리는 중",
  "Waiting for agent activity": "작업을 기다리는 중",
  "Codex is reading the task": "Codex가 작업을 읽는 중",
  "Task finished": "작업 완료",
  "Task complete": "작업 완료",
  "Session stopped": "세션 중단됨",
  "Codex resumed the task": "Codex가 작업을 재개함",
  interrupted: "중단됨",
};

const LIVE_MODE_MESSAGES: Record<NotchSnapshot["mode"], string> = {
  idle: "Codex 작업 대기 중입니다.",
  thinking: "Codex가 생각 중입니다.",
  working: "Codex가 작업 중입니다.",
  waiting: "Codex가 대기 중입니다.",
  complete: "Codex 작업이 완료되었습니다.",
  error: "Codex 작업이 중단되었습니다.",
};

const ATTENTION_KIND_LABELS: Record<AttentionKind, string> = {
  none: "",
  question: "질문",
  choice: "선택",
  commandApproval: "명령 승인",
  fileApproval: "파일 승인",
  permission: "권한 승인",
  connector: "앱 연결",
  confirmation: "확인",
};

const EMPTY_STATE: NotchState = { agents: [], focused: null, updatedAt: 0 };

let state: NotchState = EMPTY_STATE;
// Everything below still draws from one snapshot; the state only decides which
// agent that snapshot comes from.
let snapshot: NotchSnapshot = { ...EMPTY_SNAPSHOT };
let expanded = false;
let folded = false;
let foldTransition = false;
let fitFrame = 0;
let renderFrame = 0;
let selectedSessionId: string | null = null;
let sessionsRenderKey = "";
let planRenderKey = "";
let ratesRenderKey = "";
let artifactsRenderKey = "";
let usageRenderKey = "";
let contentFitRenderKey = "";
let stateSignature = "";
let hubRenderKey = "";
let subagentRenderKey = "";
let artifactsNewestUpdatedAt = 0;
let liveAnnouncedAt = 0;
let liveAnnounceTimer = 0;
let pendingAnnouncement: { message: string; level: "status" | "alert" } | null = null;
let lastAnnouncedMessage = "";
let lastAnnouncedMode: NotchSnapshot["mode"] | null = null;
let lastAnnouncedAttention: AttentionKind | null = null;
let modelPopoverOpen = false;
let modelsLoading = false;
let modelsRefreshing = false;
let modelLoadError: string | null = null;
let models: ModelOption[] = [];
const controlPreferences = new Map<string, { model: string; effort: string }>();
const instructionStatuses = new Map<string, InstructionStatus>();
let transportError: string | null = null;
let artifactAction: {
  sessionId: string;
  message: string;
  state: "working" | "success" | "error";
  until: number;
} | null = null;

const FOLD_ANIMATION_MS = 280;
// The Claude notch writes a queue file the Stop hook reads, and the notch is not a
// window for long input. Codex keeps the App Server's own ceiling.
const CLAUDE_INSTRUCTION_MAX_LENGTH = 300;
const CODEX_INSTRUCTION_MAX_LENGTH = 1_200;
const MINUTE_TEXT_REFRESH_MS = 60_000;
const LIVE_ANNOUNCE_MIN_INTERVAL_MS = 5_000;
const BASE_PHASE_FONT_SIZE = 12;
const MIN_PHASE_FONT_SIZE = 8.5;
// Both stores already cap a detail at 180 characters; this is the display cut,
// and every element that shows one clips or clamps on its own besides.
const ACTIVITY_TEXT_LIMIT = 96;
const measureCanvas = document.createElement("canvas");
const measureContext = measureCanvas.getContext("2d");
// One gauge instance owns the SVG; the renderer only pushes level, tone and
// activity into it. `#limit-value` stays in the markup and floats above it.
// Same liquid engine, different vessel per agent: a circle for Codex, a squircle
// ink well for Claude. The two notches must not read as one object recoloured.
let limitGauge = createLiquidGauge({ vessel: "circle", size: 54 });
let limitGaugeVessel: LiquidVessel = "circle";
elements.limitRing.prepend(limitGauge.element);

let brandVendor: AgentVendor | null = null;
let switchVendor: AgentVendor | null = null;
const vendorSwitch = document.createElement("button");
vendorSwitch.type = "button";
vendorSwitch.className = "vendor-switch";
vendorSwitch.addEventListener("click", (event) => {
  event.stopPropagation();
  if (switchVendor) void window.codexNotch.focusAgent(switchVendor);
});
elements.brand.append(vendorSwitch);

/** Offers the agent the user is not looking at, so one click crosses over. */
function useVendorSwitch(current: AgentVendor): void {
  const other = state.agents.find((agent) => agent.vendor !== current);
  const next = other?.vendor ?? null;
  if (next === switchVendor) return;
  switchVendor = next;
  vendorSwitch.replaceChildren();
  if (!next) return;
  vendorSwitch.append(createAgentMark(next, 12));
  const name = VENDOR_NAMES[next];
  vendorSwitch.title = `${name} 노치로 전환`;
  vendorSwitch.setAttribute("aria-label", `${name} 노치로 전환`);
}

function useBrandMark(vendor: AgentVendor): void {
  if (vendor === brandVendor) return;
  brandVendor = vendor;
  elements.brand.querySelector(".agent-mark")?.remove();
  const mark = createAgentMark(vendor, 34);
  elements.brand.prepend(mark);
}

function useGaugeVessel(vessel: LiquidVessel): void {
  if (vessel === limitGaugeVessel) return;
  limitGaugeVessel = vessel;
  limitGauge.destroy();
  limitGauge = createLiquidGauge({ vessel, size: 54 });
  elements.limitRing.prepend(limitGauge.element);
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

function setText(element: HTMLElement, value: string): void {
  if (element.textContent !== value) element.textContent = value;
}

function setTitle(element: HTMLElement, value: string): void {
  if (element.title !== value) element.title = value;
}

function setAriaLabel(element: HTMLElement, value: string): void {
  if (element.ariaLabel !== value) element.ariaLabel = value;
}

function setHidden(element: HTMLElement, hidden: boolean): void {
  if (element.hidden !== hidden) element.hidden = hidden;
}

function setData(element: HTMLElement, key: string, value: string): void {
  if (element.dataset[key] !== value) element.dataset[key] = value;
}

function setCssVar(element: HTMLElement, name: string, value: string): void {
  if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
}

function writeAnnouncement(message: string, level: "status" | "alert"): void {
  liveAnnouncedAt = Date.now();
  lastAnnouncedMessage = message;
  setText(level === "alert" ? elements.liveRegion : elements.alertRegion, "");
  setText(level === "alert" ? elements.alertRegion : elements.liveRegion, message);
}

// Screen readers only hear state transitions, never the ticking clock, and the
// newest pending message waits out the throttle instead of stacking up.
function announce(message: string, level: "status" | "alert" = "status"): void {
  // Compare against what the listener will hear next, not against what was last
  // spoken. A queued message that is superseded before the throttle expires has
  // to be replaced, otherwise the reader announces a state the notch already left.
  const nextHeard = pendingAnnouncement?.message ?? lastAnnouncedMessage;
  if (!message || message === nextHeard) return;
  const remainingMs = LIVE_ANNOUNCE_MIN_INTERVAL_MS - (Date.now() - liveAnnouncedAt);
  if (remainingMs <= 0) {
    window.clearTimeout(liveAnnounceTimer);
    liveAnnounceTimer = 0;
    pendingAnnouncement = null;
    writeAnnouncement(message, level);
    return;
  }
  pendingAnnouncement = { message, level };
  if (liveAnnounceTimer) return;
  liveAnnounceTimer = window.setTimeout(() => {
    liveAnnounceTimer = 0;
    const queued = pendingAnnouncement;
    pendingAnnouncement = null;
    if (queued) writeAnnouncement(queued.message, queued.level);
  }, remainingMs);
}

function announceStateTransition(mode: NotchSnapshot["mode"], attentionKind: AttentionKind): void {
  const seeded = lastAnnouncedMode !== null;
  const modeChanged = mode !== lastAnnouncedMode;
  const attentionChanged = attentionKind !== lastAnnouncedAttention;
  lastAnnouncedMode = mode;
  lastAnnouncedAttention = attentionKind;
  if (!seeded) return;
  if (attentionChanged && attentionKind !== "none") {
    announce(`${ATTENTION_KIND_LABELS[attentionKind]} 응답이 필요합니다.`, "alert");
    return;
  }
  if (attentionChanged) {
    announce("응답 요청이 해소되었습니다.");
    return;
  }
  if (modeChanged) announce(LIVE_MODE_MESSAGES[mode]);
}

function localizePhase(value: string): string {
  return PHASE_LABELS[value.trim().toLowerCase()] ?? value;
}

function localizeSystemText(value: string): string {
  return SYSTEM_TEXT_LABELS[value] ?? value;
}

/**
 * Keeps the author's own wording and only trims it, the way the Claude adapter
 * already does (`firstSentence` in src/main/claude/claude-transcript.ts).
 */
function shortenActivityText(value: string, limit = ACTIVITY_TEXT_LIMIT): string {
  const firstLine = value.split(/\r?\n/u).find((line) => line.trim().length > 0)?.trim() ?? "";
  if (!firstLine) return "";
  // A period earlier than this is usually a version or a file name, not a sentence end.
  const stop = firstLine.search(/[.!?。](?:\s|$)/u);
  const sentence = stop >= 8 ? firstLine.slice(0, stop + 1) : firstLine;
  const compact = sentence.replace(/\s+/gu, " ").trim();
  return compact.length > limit ? `${compact.slice(0, limit - 1)}…` : compact;
}

/**
 * Only names the store already fixed — a session state or a humanized tool name
 * — become Korean. Everything else is the agent's sentence about its own work,
 * so it is shown as written. The renderer used to assemble Korean from English
 * fragments through 33 prefix rules; anything with an unfamiliar object fell
 * through to a contentless phrase, which is worse than the original line.
 */
function localizeActivityText(value: string): string {
  const text = localizeSystemText(value).trim();
  if (!text) return "";
  return PHASE_LABELS[text.toLowerCase()] ?? shortenActivityText(text);
}

function isWeeklyRate(rate: RateLimitView): boolean {
  return Boolean(
    (rate.windowMinutes !== null && rate.windowMinutes >= 7 * 24 * 60) ||
    / · weekly$/iu.test(rate.label),
  );
}

// Mirrors `explicitModelId`/`selectRateLimitsForModel` in main/codex/codex-service.ts;
// the renderer is a plain script and cannot import it.
function explicitModelId(value: string): string | null {
  const normalized = value.toLowerCase().replace(/[\s_]+/g, "-");
  const match = normalized.match(/gpt-?(\d+(?:\.\d+)?)(?:-codex)?(?:-([a-z][a-z0-9]*))?/u);
  if (!match?.[1]) return null;
  return `gpt-${match[1]}${match[2] ? `-${match[2]}` : ""}`;
}

function selectRatesForModel(rates: RateLimitView[], model: string | null): RateLimitView[] {
  if (!rates.length) return [];
  const generic = rates.filter((rate) => explicitModelId(rate.label) === null);
  if (!model) return generic.length ? generic : rates;
  const current = explicitModelId(model);
  if (!current) return generic;
  const exact = rates.filter((rate) => explicitModelId(rate.label) === current);
  if (exact.length) return exact;
  const currentBase = current.match(/^gpt-\d+(?:\.\d+)?/u)?.[0] ?? current;
  const sameBase = rates.filter((rate) => explicitModelId(rate.label) === currentBase);
  return sameBase.length ? sameBase : generic;
}

function ratePeriodLabel(rate: RateLimitView): string {
  return isWeeklyRate(rate) ? "주간 활동량" : "세션 활동량";
}

function cleanDisplayText(value: string | null | undefined): string {
  return (value ?? "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/[*_~`#>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function measuredTextWidth(element: HTMLElement): number {
  const text = element.textContent ?? "";
  if (!text || !measureContext) return 0;
  const style = getComputedStyle(element);
  measureContext.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const letterSpacing = Number.parseFloat(style.letterSpacing) || 0;
  return measureContext.measureText(text).width + Math.max(0, text.length - 1) * letterSpacing;
}

function scheduleContentFit(): void {
  window.cancelAnimationFrame(fitFrame);
  fitFrame = window.requestAnimationFrame(() => {
    if (expanded || folded || foldTransition) {
      document.body.classList.remove("summary-wrap");
      return;
    }

    document.body.classList.remove("summary-wrap");
    elements.phase.style.removeProperty("font-size");
    elements.detail.style.removeProperty("font-size");

    const currentStatusWidth = elements.statusCore.getBoundingClientRect().width;
    const phaseWidth = measuredTextWidth(elements.phase);
    const availableStatusWidth = Math.max(1, currentStatusWidth - 16);
    const fittedPhaseSize = Math.max(
      MIN_PHASE_FONT_SIZE,
      Math.min(BASE_PHASE_FONT_SIZE, BASE_PHASE_FONT_SIZE * (availableStatusWidth / Math.max(1, phaseWidth))),
    );
    const requiresWrap =
      phaseWidth * (MIN_PHASE_FONT_SIZE / BASE_PHASE_FONT_SIZE) > availableStatusWidth;

    if (requiresWrap) {
      document.body.classList.add("summary-wrap");
      elements.phase.style.fontSize = "9px";
    } else {
      elements.phase.style.fontSize = `${fittedPhaseSize.toFixed(2)}px`;
    }
  });
}

// Minutes only: a seconds clock repainted the whole notch every second for a
// number nobody reads at that resolution.
function formatDuration(milliseconds: number): string {
  const totalMinutes = Math.max(0, Math.floor(milliseconds / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours}시간 ${minutes}분`;
  return totalMinutes > 0 ? `${minutes}분` : "1분 미만";
}

function formatSessionTime(session: SessionProgress): string {
  if (!session.startedAt) return "--:--";
  const end = session.completedAt ?? Date.now();
  return formatDuration(end - session.startedAt);
}

function formatArtifactAge(updatedAt: number): string {
  const delta = Math.max(0, Date.now() - updatedAt);
  if (delta < 60_000) return "방금 갱신";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}분 전 갱신`;
  if (delta < 24 * 3_600_000) return `${Math.floor(delta / 3_600_000)}시간 전 갱신`;
  return `${Math.floor(delta / (24 * 3_600_000))}일 전 갱신`;
}

function formatArtifactTimestamp(updatedAt: number): string {
  return `${new Intl.DateTimeFormat("ko-KR", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(updatedAt))} 갱신`;
}

function formatArtifactSize(size: number | null): string {
  if (size === null) return "크기 확인 불가";
  if (size < 1_024) return `${size} B`;
  if (size < 1_024 * 1_024) return `${Math.max(0.1, size / 1_024).toFixed(1)} KB`;
  if (size < 1_024 * 1_024 * 1_024) return `${(size / (1_024 * 1_024)).toFixed(1)} MB`;
  return `${(size / (1_024 * 1_024 * 1_024)).toFixed(1)} GB`;
}

function sessionElapsedMs(session: SessionProgress): number {
  if (!session.startedAt) return 0;
  return Math.max(0, (session.completedAt ?? Date.now()) - session.startedAt);
}

function formatReset(rate: RateLimitView): string {
  if (!rate.resetsAt) return `${Math.round(rate.remainingPercent)}%`;
  const delta = rate.resetsAt - Date.now();
  if (delta <= 0) return "충전 중";
  const hours = Math.floor(delta / 3_600_000);
  const minutes = Math.floor((delta % 3_600_000) / 60_000);
  return hours > 0 ? `${hours}시간 ${minutes}분` : `${Math.max(1, minutes)}분`;
}

const WEEKDAY_LABELS = ["일", "월", "화", "수", "목", "금", "토"];

function weekdayPartLabel(at: number): string {
  const date = new Date(at);
  const weekday = WEEKDAY_LABELS[date.getDay()] ?? "";
  const hour = date.getHours();
  const part = hour < 6 ? "새벽" : hour < 12 ? "오전" : hour < 18 ? "오후" : "밤";
  return `${weekday} ${part}`;
}

/**
 * `exhaustsAt` is extrapolated from the observed burn rate, not something the
 * vendor promised, so "예상" has to survive every branch. An empty string means
 * there is no forecast and the row keeps its plain wording.
 */
function formatExhaustEstimate(rate: RateLimitView): string {
  const exhaustsAt = rate.exhaustsAt ?? null;
  if (!exhaustsAt) return "";
  const delta = exhaustsAt - Date.now();
  if (delta <= 0) return "곧 소진 예상";
  if (delta < 3_600_000) return `${Math.max(1, Math.round(delta / 60_000))}분 내 소진 예상`;
  if (delta < 12 * 3_600_000) return `${Math.max(1, Math.round(delta / 3_600_000))}시간 내 소진 예상`;
  return `${weekdayPartLabel(exhaustsAt)} 소진 예상`;
}

/**
 * Only the silence is reported. The local transcript carries no approval signal,
 * so the notch must not upgrade "nothing was written" into "waiting for you".
 */
function formatStallText(stalledSince: number | null | undefined): string {
  if (!stalledSince) return "";
  const minutes = Math.floor(Math.max(0, Date.now() - stalledSince) / 60_000);
  if (minutes < 1) return "잠시 조용함";
  if (minutes < 60) return `${minutes}분째 조용함`;
  return `${Math.floor(minutes / 60)}시간째 조용함`;
}

// Codex publishes every bucket of the account; the gauge follows the session on
// screen, so a Spark session shows the Spark limit and anything else the general one.
function weeklyRatesForDisplay(): RateLimitView[] {
  const weekly = snapshot.rateLimits.filter(isWeeklyRate);
  return snapshot.vendor === "codex"
    ? selectRatesForModel(weekly, currentDisplaySession()?.model ?? null)
    : weekly;
}

function primaryRate(): RateLimitView | null {
  return weeklyRatesForDisplay()[0] ?? null;
}

function modelDisplayName(modelId: string | null): string {
  if (!modelId) return "확인 중";
  const listed = models.find((entry) => entry.id === modelId);
  if (listed) return listed.displayName;
  return modelId
    .replace(/^gpt-/iu, "GPT-")
    .replace(/-(codex|sol|terra|luna|spark)\b/giu, (_match, word: string) =>
      `-${word[0]?.toUpperCase() ?? ""}${word.slice(1).toLowerCase()}`);
}

function currentModelLabel(session: SessionProgress | null): string {
  if (!session?.model) return "확인 중";
  const effort = session.effort ? ` · ${session.effort.toUpperCase()}` : "";
  return `${modelDisplayName(session.model)}${effort}`;
}

function isSubtaskSession(session: SessionProgress): boolean {
  return session.origin === "subagent" || session.parentThreadId !== null;
}

function rootSessionFor(session: SessionProgress): SessionProgress | null {
  let current = session;
  const visited = new Set<string>();
  while (isSubtaskSession(current)) {
    if (visited.has(current.threadId)) return null;
    visited.add(current.threadId);
    const parentId = current.openThreadId ?? current.parentThreadId;
    if (!parentId || parentId === current.threadId) return null;
    const parent = snapshot.sessions.find((candidate) => candidate.threadId === parentId);
    if (!parent) return null;
    current = parent;
  }
  return current;
}

function currentDisplaySession(): SessionProgress | null {
  const selected = selectedSessionId
    ? snapshot.sessions.find((session) => session.threadId === selectedSessionId)
    : null;
  const primary = snapshot.sessions.find((session) => session.threadId === snapshot.primarySessionId) ?? null;
  const target = selected ?? primary;
  if (target) return isSubtaskSession(target) ? rootSessionFor(target) : target;
  return snapshot.sessions.find((session) => !isSubtaskSession(session)) ?? null;
}

function currentDisplayAttention(session: SessionProgress | null): SessionProgress["attention"] {
  if (session?.attention) return session.attention;
  const primary = snapshot.sessions.find((candidate) => candidate.threadId === snapshot.primarySessionId);
  if (!primary?.attention) return null;
  if (!session) return primary.attention;
  return rootSessionFor(primary)?.threadId === session.threadId ? primary.attention : null;
}

function controlPreference(session: SessionProgress | null): { model: ModelOption; effort: string } | null {
  const key = session?.openThreadId;
  if (!key || !models.length) return null;
  const saved = controlPreferences.get(key);
  const model =
    models.find((entry) => entry.id === saved?.model) ??
    models.find((entry) => entry.id === session.model) ??
    models.find((entry) => entry.isDefault) ??
    models[0];
  if (!model) return null;
  const effortOptions = model.supportedReasoningEfforts.map((entry) => entry.id);
  const effort =
    (saved?.effort && effortOptions.includes(saved.effort) ? saved.effort : null) ??
    (session.effort && effortOptions.includes(session.effort) ? session.effort : null) ??
    model.defaultReasoningEffort ??
    effortOptions[0] ??
    "medium";
  return { model, effort };
}

function cycleModel(direction: -1 | 1): void {
  const session = currentDisplaySession();
  const key = session?.openThreadId;
  const current = controlPreference(session);
  if (!key || !current || models.length < 2) return;
  const index = models.findIndex((entry) => entry.id === current.model.id);
  const next = models[(index + direction + models.length) % models.length];
  if (!next) return;
  const efforts = next.supportedReasoningEfforts.map((entry) => entry.id);
  const effort = efforts.includes(current.effort)
    ? current.effort
    : next.defaultReasoningEffort ?? efforts[0] ?? "medium";
  controlPreferences.set(key, { model: next.id, effort });
  render();
}

function cycleEffort(direction: -1 | 1): void {
  const session = currentDisplaySession();
  const key = session?.openThreadId;
  const current = controlPreference(session);
  if (!key || !current) return;
  const efforts = current.model.supportedReasoningEfforts.map((entry) => entry.id);
  if (efforts.length < 2) return;
  const index = Math.max(0, efforts.indexOf(current.effort));
  const effort = efforts[(index + direction + efforts.length) % efforts.length];
  if (!effort) return;
  controlPreferences.set(key, { model: current.model.id, effort });
  render();
}

function isClaudeNotch(): boolean {
  return snapshot.vendor === "claude";
}

/**
 * Codex is driven through its App Server thread, so an instruction needs the
 * openable thread id. Claude has no such handle — the queue file the Stop hook
 * reads is named after the session itself.
 */
function instructionTargetId(session: SessionProgress | null): string | null {
  if (!session) return null;
  return isClaudeNotch() ? session.threadId : session.openThreadId;
}

function instructionBusy(state: InstructionStatus["state"] | null | undefined): boolean {
  return state === "queued" || state === "starting" || state === "running";
}

// Claude has no model-list RPC of its own — that endpoint belongs to the Codex
// App Server — so the pickers stay out of the way and the card only carries the
// instruction itself.
function renderClaudeControls(session: SessionProgress | null): void {
  const targetThreadId = instructionTargetId(session);
  const status = targetThreadId ? instructionStatuses.get(targetThreadId) : null;
  const busy = instructionBusy(status?.state);
  const activeSession = Boolean(
    session && (session.mode === "thinking" || session.mode === "working" || session.mode === "waiting"),
  );

  modelPopoverOpen = false;
  setHidden(elements.modelPopover, true);
  elements.modelToggle.disabled = true;
  elements.modelToggle.setAttribute("aria-expanded", "false");
  elements.modelPrev.disabled = true;
  elements.modelNext.disabled = true;
  elements.effortPrev.disabled = true;
  elements.effortNext.disabled = true;
  setText(elements.controlSummary, targetThreadId ? "다음 턴 예약" : "제어할 Claude 작업 없음");

  elements.instructionInput.maxLength = CLAUDE_INSTRUCTION_MAX_LENGTH;
  elements.instructionInput.disabled = false;
  elements.instructionSend.disabled =
    !targetThreadId || busy || !elements.instructionInput.value.trim();
  setText(elements.instructionSend,
    status?.state === "queued" ? "예약됨" : status?.state === "starting" ? "전송 중" : "예약");

  const message = status?.message ?? (!targetThreadId
    ? "지시를 보낼 Claude 작업이 없습니다."
    : activeSession
      ? "지금 턴이 끝나면 다음 턴에 전달됩니다."
      : "다음 턴에 전달됩니다.");
  setText(elements.instructionStatus, message);
  setData(elements.instructionStatus, "state", status?.state ?? "idle");
}

function renderControls(session: SessionProgress | null): void {
  if (isClaudeNotch()) {
    renderClaudeControls(session);
    return;
  }
  elements.instructionInput.maxLength = CODEX_INSTRUCTION_MAX_LENGTH;
  const preference = controlPreference(session);
  const targetThreadId = session?.openThreadId ?? null;
  const status = targetThreadId ? instructionStatuses.get(targetThreadId) : null;
  const localOnly = Boolean(session && !targetThreadId);
  const busy = status?.state === "queued" || status?.state === "starting" || status?.state === "running";
  const activeSession = Boolean(
    session && (session.mode === "thinking" || session.mode === "working" || session.mode === "waiting"),
  );
  const unavailable = modelsLoading || !preference || localOnly;
  const controlsLocked = busy || localOnly;

  elements.modelToggle.disabled = controlsLocked;
  elements.modelToggle.setAttribute("aria-expanded", String(modelPopoverOpen && !controlsLocked));
  elements.modelPrev.disabled = controlsLocked || models.length < 2;
  elements.modelNext.disabled = controlsLocked || models.length < 2;
  const effortCount = preference?.model.supportedReasoningEfforts.length ?? 0;
  elements.effortPrev.disabled = controlsLocked || effortCount < 2;
  elements.effortNext.disabled = controlsLocked || effortCount < 2;
  setText(
    elements.modelValue,
    preference?.model.displayName ?? (modelsLoading ? "불러오는 중" : targetThreadId ? "불러오기" : "사용 불가"),
  );
  setText(elements.effortValue, preference?.effort.toUpperCase() ?? "—");
  setText(elements.controlSummary,
    preference ? `${preference.model.displayName} · ${preference.effort.toUpperCase()}` : "제어할 Codex 작업 없음");

  elements.instructionInput.disabled = false;
  elements.instructionSend.disabled =
    unavailable || Boolean(modelLoadError) || busy || !elements.instructionInput.value.trim();
  setText(elements.instructionSend,
    status?.state === "queued"
      ? "예약됨"
      : status?.state === "starting"
        ? "전송 중"
        : status?.state === "running"
          ? "작업 중"
          : session?.openThreadId && !activeSession
            ? "계속하기"
            : "보내기");

  const message = transportError
    ? transportError
    : modelLoadError
    ? modelLoadError
    : modelsLoading
      ? "모델 목록을 불러오는 중입니다."
      : localOnly
        ? "로컬 미리보기 세션은 지시를 보낼 수 없습니다."
        : status?.message ??
          (session?.access === "parent"
            ? activeSession
              ? "진행 중인 상위 Codex 작업이 끝나면 다음 턴으로 예약됩니다."
              : "상위 Codex 작업의 다음 턴으로 바로 전송됩니다."
            : activeSession
              ? "진행 중이면 완료 후 같은 Codex 작업의 다음 턴으로 예약됩니다."
              : "선택한 Codex 작업의 다음 턴으로 바로 전송됩니다.");
  setText(elements.instructionStatus, message);
  setData(elements.instructionStatus, "state", status?.state ?? (modelLoadError ? "error" : "idle"));

  if (controlsLocked) modelPopoverOpen = false;
  setHidden(elements.modelPopover, !modelPopoverOpen);
}

async function refreshModels(force = false): Promise<void> {
  if (modelsRefreshing) return;
  modelsRefreshing = true;
  if (!models.length) modelsLoading = true;
  try {
    const availableModels = await window.codexNotch.getModels(force);
    models = availableModels;
    modelsLoading = false;
    modelLoadError = null;
  } catch (error: unknown) {
    modelsLoading = false;
    if (!models.length) {
      modelLoadError = error instanceof Error ? error.message : "모델 목록을 불러오지 못했습니다.";
    }
  } finally {
    modelsRefreshing = false;
    render();
  }
}

function currentAttentionKind(attention: SessionProgress["attention"]): AttentionKind {
  return attention?.kind ?? "none";
}

function createSessionRow(session: SessionProgress, children: SessionProgress[] = []): HTMLDivElement {
  const row = document.createElement("div");
  const representative =
    children.find((child) => child.attention !== null) ??
    children.find((child) => ["thinking", "working", "waiting"].includes(child.mode)) ??
    session;
  const primary = snapshot.sessions.find((candidate) => candidate.threadId === snapshot.primarySessionId) ?? null;
  const primaryRoot = primary && isSubtaskSession(primary) ? rootSessionFor(primary) : primary;
  const activeRootId = selectedSessionId ?? primaryRoot?.threadId ?? snapshot.primarySessionId;
  const isSelected = session.threadId === activeRootId;
  const stallText = formatStallText(representative.stalledSince);
  row.className = [
    "session-row",
    isSelected ? "selected" : "",
    session.threadId === primaryRoot?.threadId ? "primary" : "",
    session.access === "localOnly" ? "local-only" : "",
    stallText ? "stalled" : "",
  ]
    .filter(Boolean)
    .join(" ");
  row.dataset.threadId = session.threadId;
  row.tabIndex = 0;
  row.role = "button";
  row.ariaLabel = `${session.title} 본작업 선택`;

  const dot = document.createElement("span");
  dot.className = "session-dot";
  dot.style.setProperty(
    "--session-color",
    representative.attention ? "#ffb340" : SESSION_COLORS[representative.mode],
  );

  const copy = document.createElement("span");
  copy.className = "session-copy";
  const title = document.createElement("strong");
  const activity = localizeActivityText(
    cleanDisplayText(representative.attention?.label ?? representative.detail),
  );
  title.textContent = cleanDisplayText(session.title) || session.cwdLabel;
  title.title = title.textContent;
  const phase = document.createElement("span");
  const accessLabel = session.access === "direct" ? "본작업" : "로컬 본작업";
  const activityLabel = activity || localizePhase(representative.phase);
  const phaseLabel = children.length
    ? `${accessLabel} · 하위 작업: ${activityLabel}`
    : `${accessLabel} · ${activityLabel}`;
  phase.textContent = `${phaseLabel} · `;
  // Both the elapsed clock and the silence counter live in their own nodes so
  // the fast path can refresh them without rebuilding the row.
  if (stallText) {
    const stall = document.createElement("span");
    stall.className = "session-stall";
    stall.dataset.threadId = representative.threadId;
    stall.textContent = stallText;
    phase.append(stall, " · ");
  }
  const time = document.createElement("span");
  time.className = "session-time";
  time.dataset.threadId = representative.threadId;
  time.textContent = formatSessionTime(representative);
  phase.append(time);
  phase.title = cleanDisplayText(representative.attention?.detail ?? representative.detail) || activityLabel;
  copy.append(title, phase);

  const actions = document.createElement("span");
  actions.className = "session-actions";

  if (session.openThreadId) {
    const openButton = document.createElement("button");
    openButton.type = "button";
    openButton.className = "session-open";
    openButton.textContent = "↗";
    openButton.title = session.access === "parent" ? "상위 Codex 작업 열기" : "Codex 작업 열기";
    openButton.ariaLabel = openButton.title;
    openButton.addEventListener("click", (event) => {
      event.stopPropagation();
      void window.codexNotch.openThread(session.openThreadId!);
    });
    actions.append(openButton);
  } else {
    const badge = document.createElement("span");
    badge.className = "session-access-badge";
    badge.textContent = "로컬";
    badge.title = "로컬 미리보기 전용 세션입니다. Codex Desktop에서 직접 열 수 없습니다.";
    actions.append(badge);
  }

  const select = (): void => {
    if (selectedSessionId === session.threadId) return;
    selectedSessionId = session.threadId;
    render();
  };
  row.addEventListener("click", select);
  row.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    select();
  });
  row.append(dot, copy, actions);
  return row;
}

function subtaskActivity(session: SessionProgress): string {
  if (session.attention) return ATTENTION_KIND_LABELS[session.attention.kind];
  const detail = localizeActivityText(cleanDisplayText(session.detail));
  return detail || localizePhase(session.phase) || "작업 중";
}

function createSubtaskRow(session: SessionProgress): HTMLDivElement {
  const row = document.createElement("div");
  row.className = `subtask-row${session.attention ? " attention" : ""}`;
  row.dataset.threadId = session.threadId;
  row.dataset.detailControls = "false";
  const activity = subtaskActivity(session);
  row.ariaLabel = `하위 작업: ${activity}`;

  const dot = document.createElement("span");
  dot.className = "subtask-dot";
  dot.style.setProperty("--session-color", session.attention ? "#ffb340" : SESSION_COLORS[session.mode]);
  const summary = document.createElement("span");
  summary.className = "subtask-summary";
  summary.textContent = activity;
  summary.title = cleanDisplayText(session.attention?.detail ?? session.detail) || activity;
  row.append(dot, summary);

  if (session.attention?.openThreadId) {
    const openButton = document.createElement("button");
    openButton.type = "button";
    openButton.className = "subtask-open";
    openButton.textContent = "↗";
    openButton.title = "응답할 상위 Codex 작업 열기";
    openButton.ariaLabel = openButton.title;
    openButton.addEventListener("click", () => {
      void window.codexNotch.openThread(session.attention!.openThreadId!);
    });
    row.append(openButton);
  }
  return row;
}

function createSessionGroup(root: SessionProgress, children: SessionProgress[]): HTMLDivElement {
  const group = document.createElement("div");
  group.className = "session-group";
  group.dataset.rootThreadId = root.threadId;
  group.append(createSessionRow(root, children));
  if (!children.length) return group;

  const childList = document.createElement("div");
  childList.className = "subtasks-list";
  childList.ariaLabel = `${root.title}의 하위 작업 ${children.length}개`;
  const heading = document.createElement("div");
  heading.className = "subtasks-heading";
  heading.innerHTML = `<span>하위 작업</span><b>${children.length}</b>`;
  childList.append(heading);
  for (const child of children) childList.append(createSubtaskRow(child));
  group.append(childList);
  return group;
}

function groupedSessions(): {
  groups: Array<{ root: SessionProgress; children: SessionProgress[] }>;
  orphans: SessionProgress[];
} {
  const roots = snapshot.sessions.filter((session) => !isSubtaskSession(session));
  const childrenByRoot = new Map<string, SessionProgress[]>();
  const orphans: SessionProgress[] = [];
  for (const session of snapshot.sessions) {
    if (!isSubtaskSession(session)) continue;
    const root = rootSessionFor(session);
    if (!root || !roots.some((candidate) => candidate.threadId === root.threadId)) {
      orphans.push(session);
      continue;
    }
    const children = childrenByRoot.get(root.threadId) ?? [];
    children.push(session);
    childrenByRoot.set(root.threadId, children);
  }
  return {
    groups: roots.map((root) => ({ root, children: childrenByRoot.get(root.threadId) ?? [] })),
    orphans,
  };
}

function updateSessionTimes(): void {
  const sessionsById = new Map(snapshot.sessions.map((session) => [session.threadId, session]));
  for (const time of elements.sessionsList.querySelectorAll<HTMLElement>(".session-time")) {
    const session = time.dataset.threadId ? sessionsById.get(time.dataset.threadId) : null;
    if (session) setText(time, formatSessionTime(session));
  }
  for (const stall of elements.sessionsList.querySelectorAll<HTMLElement>(".session-stall")) {
    const session = stall.dataset.threadId ? sessionsById.get(stall.dataset.threadId) : null;
    const text = formatStallText(session?.stalledSince);
    if (text) setText(stall, text);
  }
}

function renderSessions(): void {
  const nextKey = JSON.stringify([
    selectedSessionId ?? snapshot.primarySessionId,
    snapshot.primarySessionId,
    snapshot.sessions.map((session) => [
      session.threadId,
      session.title,
      session.cwdLabel,
      session.mode,
      session.phase,
      session.detail,
      session.access,
      session.origin,
      session.parentThreadId,
      session.openThreadId,
      session.completedAt,
      session.attention?.id,
      session.attention?.label,
      session.attention?.detail,
      // Whether the row carries a silence chip at all, not how long it has been
      // silent — the counter itself is refreshed in place every minute.
      session.stalledSince !== null,
    ]),
  ]);

  if (nextKey === sessionsRenderKey) {
    updateSessionTimes();
    return;
  }

  const scrollTop = elements.sessionsList.scrollTop;
  const fragment = document.createDocumentFragment();
  const hierarchy = groupedSessions();
  if (!snapshot.sessions.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "최근 Codex 세션 없음";
    fragment.append(empty);
  } else {
    for (const group of hierarchy.groups) fragment.append(createSessionGroup(group.root, group.children));
    if (hierarchy.orphans.length) {
      const orphanGroup = document.createElement("div");
      orphanGroup.className = "orphan-subtasks";
      const heading = document.createElement("div");
      heading.className = "subtasks-heading orphan-heading";
      heading.innerHTML = `<span>하위 작업</span><b>${hierarchy.orphans.length}</b>`;
      orphanGroup.append(heading);
      for (const child of hierarchy.orphans) orphanGroup.append(createSubtaskRow(child));
      fragment.append(orphanGroup);
    }
  }
  elements.sessionsList.replaceChildren(fragment);
  elements.sessionsList.scrollTop = scrollTop;
  sessionsRenderKey = nextKey;
}

async function runArtifactAction(
  sessionId: string,
  artifact: SessionProgress["artifacts"][number],
  action: "open" | "reveal",
): Promise<void> {
  if (!artifact.exists) return;
  artifactAction = {
    sessionId,
    message: action === "open" ? "파일 여는 중" : "탐색기 여는 중",
    state: "working",
    until: Date.now() + 10_000,
  };
  scheduleRender();
  try {
    const result = action === "open"
      ? await window.codexNotch.openArtifact(artifact.path)
      : await window.codexNotch.revealArtifact(artifact.path);
    artifactAction = {
      sessionId,
      message: result.message,
      state: result.ok ? "success" : "error",
      until: Date.now() + 4_000,
    };
  } catch (error) {
    artifactAction = {
      sessionId,
      message: error instanceof Error ? error.message : "산출물을 열 수 없습니다.",
      state: "error",
      until: Date.now() + 4_000,
    };
  }
  scheduleRender();
}

function renderArtifacts(
  artifacts: SessionProgress["artifacts"],
  sessionId: string | null,
): void {
  const sorted = [...artifacts].sort(
    (left, right) => right.updatedAt - left.updatedAt || left.name.localeCompare(right.name),
  );
  const hasArtifacts = sorted.length > 0;
  setHidden(elements.artifactsCard, !hasArtifacts);
  document.body.classList.toggle("has-artifacts", hasArtifacts);

  if (!hasArtifacts || !sessionId) {
    if (elements.artifactsList.childElementCount) elements.artifactsList.replaceChildren();
    artifactsRenderKey = "";
    artifactsNewestUpdatedAt = 0;
    return;
  }

  const activeAction = artifactAction?.sessionId === sessionId && artifactAction.until > Date.now()
    ? artifactAction
    : null;
  if (artifactAction && !activeAction && artifactAction.until <= Date.now()) artifactAction = null;
  const newest = sorted[0]!;
  artifactsNewestUpdatedAt = newest.updatedAt;
  setText(elements.artifactsCount, `${sorted.length}개`);
  setText(elements.artifactsStatus, activeAction?.message ?? formatArtifactAge(newest.updatedAt));
  setData(elements.artifactsCard, "state", activeAction?.state ?? "idle");

  const nextKey = JSON.stringify([
    sessionId,
    sorted.map((artifact) => [
      artifact.path,
      artifact.name,
      artifact.relativePath,
      artifact.updatedAt,
      artifact.size,
      artifact.exists,
    ]),
  ]);
  if (nextKey === artifactsRenderKey) return;

  const fragment = document.createDocumentFragment();
  for (const artifact of sorted) {
    const row = document.createElement("div");
    row.className = `artifact-row${artifact.exists ? "" : " missing"}`;
    row.title = artifact.path;

    const openButton = document.createElement("button");
    openButton.type = "button";
    openButton.className = "artifact-open";
    openButton.disabled = !artifact.exists;
    openButton.ariaLabel = artifact.exists
      ? `${artifact.name} 파일 열기`
      : `${artifact.name} 파일을 찾을 수 없음`;

    const icon = document.createElement("span");
    icon.className = "artifact-icon";
    const extension = artifact.name.includes(".") ? artifact.name.split(".").pop() ?? "파일" : "파일";
    icon.textContent = extension.slice(0, 4).toLocaleUpperCase("ko-KR");

    const copy = document.createElement("span");
    copy.className = "artifact-copy";
    const name = document.createElement("strong");
    name.textContent = artifact.name;
    const meta = document.createElement("span");
    meta.textContent = artifact.exists
      ? `${formatArtifactSize(artifact.size)} · ${formatArtifactTimestamp(artifact.updatedAt)}`
      : `파일 없음 · ${formatArtifactTimestamp(artifact.updatedAt)}`;
    copy.append(name, meta);
    openButton.append(icon, copy);
    openButton.addEventListener("click", () => void runArtifactAction(sessionId, artifact, "open"));

    const revealButton = document.createElement("button");
    revealButton.type = "button";
    revealButton.className = "artifact-reveal";
    revealButton.textContent = "위치";
    revealButton.disabled = !artifact.exists;
    revealButton.ariaLabel = `${artifact.name} 탐색기에서 위치 열기`;
    revealButton.addEventListener("click", () => void runArtifactAction(sessionId, artifact, "reveal"));

    row.append(openButton, revealButton);
    fragment.append(row);
  }
  elements.artifactsList.replaceChildren(fragment);
  artifactsRenderKey = nextKey;
}

function renderPlan(plan: PlanStep[], timeline: TimelineStep[] = []): void {
  // Claude reports a real task list; Codex reports an update_plan. Same card,
  // whichever the focused agent actually has.
  const steps: PlanStep[] = timeline.length
    ? timeline.map((step) => ({ label: step.label, status: step.status }))
    : plan;
  const completed = steps.filter((step) => step.status === "completed").length;
  setText(elements.planProgress, `${completed}/${steps.length}`);
  const nextKey = JSON.stringify(steps);
  if (nextKey === planRenderKey) return;

  elements.planList.replaceChildren();
  if (!steps.length) {
    elements.planList.className = "plan-list empty-state";
    elements.planList.textContent = "진행 중인 계획 없음";
    planRenderKey = nextKey;
    return;
  }
  elements.planList.className = "plan-list";
  for (const step of steps.slice(0, 5)) {
    const item = document.createElement("div");
    item.className = `plan-step ${step.status}`;
    item.textContent = localizeActivityText(step.label);
    elements.planList.append(item);
  }
  planRenderKey = nextKey;
}

// The bands are the same; the hues follow the agent. Codex reads cool against
// its pure black, Claude reads earthy against warm graphite.
function usagePalette(remaining: number, vendor: AgentVendor = "codex"): { color: string; rgb: string; band: string } {
  const claude = vendor === "claude";
  if (remaining <= 10) {
    return claude
      ? { color: "#c4564a", rgb: "196, 86, 74", band: "critical" }
      : { color: "#ff5d73", rgb: "255, 93, 115", band: "critical" };
  }
  if (remaining <= 20) {
    return claude
      ? { color: "#e0a33e", rgb: "224, 163, 62", band: "low" }
      : { color: "#ffb340", rgb: "255, 179, 64", band: "low" };
  }
  if (remaining <= 60) {
    return claude
      ? { color: "#d4a27f", rgb: "212, 162, 127", band: "medium" }
      : { color: "#5fcbbb", rgb: "95, 203, 187", band: "medium" };
  }
  return claude
    ? { color: "#a8a294", rgb: "168, 162, 148", band: "high" }
    : { color: "#91abc5", rgb: "145, 171, 197", band: "high" };
}

function activeLiquidSessionCount(): number {
  const activeSessions = snapshot.sessions.filter(
    (session) => session.mode === "thinking" || session.mode === "working",
  ).length;
  if (activeSessions > 0) return activeSessions;
  return snapshot.mode === "thinking" || snapshot.mode === "working" ? 1 : 0;
}

function rateColor(remaining: number): string {
  return usagePalette(remaining).color;
}

function rateValueText(rate: RateLimitView): string {
  if (!rate.resetsAt) return `${Math.round(rate.remainingPercent)}% 남음`;
  const reset = formatReset(rate);
  return `${Math.round(rate.remainingPercent)}% 남음 · ${reset}${reset === "충전 중" ? "" : " 후 충전"}`;
}

// The reset countdown and the exhaustion forecast are the only minute-scale
// texts in the card, so they are refreshed in place instead of keeping a minute
// bucket in the render key.
function updateRateResetTexts(): void {
  const ratesById = new Map(snapshot.rateLimits.map((rate) => [rate.id, rate]));
  for (const item of elements.rateList.querySelectorAll<HTMLElement>(".rate-item")) {
    const rate = item.dataset.rateId ? ratesById.get(item.dataset.rateId) : null;
    const value = item.querySelector<HTMLElement>(".rate-value");
    if (!rate || !value) continue;
    const text = rateValueText(rate);
    setText(value, text);
    setTitle(value, text);
    const exhaust = item.querySelector<HTMLElement>(".rate-exhaust");
    const estimate = formatExhaustEstimate(rate);
    if (exhaust && estimate) {
      setText(exhaust, estimate);
      setTitle(exhaust, `${ratePeriodLabel(rate)} ${estimate}`);
    }
  }
}

// The silence counter ticks on the same clock as everything else; whether the
// chip exists at all is still decided by a full render.
function refreshStallText(): void {
  if (elements.stallNote.hidden) return;
  const text = formatStallText(currentDisplaySession()?.stalledSince);
  if (text) setText(elements.stallNote, text);
}

function refreshMinuteTexts(): void {
  if (folded && !foldTransition) return;
  // Snapshots now arrive only when their content changes, so the minute clock
  // owns every elapsed text, including the hub pods a full render redraws.
  if (state.focused === null && state.agents.length > 1) scheduleRender();
  refreshElapsedTexts();
  updateRateResetTexts();
  refreshStallText();
  updateSessionTimes();
  if (!artifactsNewestUpdatedAt || artifactAction) return;
  setText(elements.artifactsStatus, formatArtifactAge(artifactsNewestUpdatedAt));
}

function renderRates(): void {
  // Weekly only: the five-hour window resets too often to plan around, and two
  // rows of near-identical bars made neither of them read.
  const visibleRates = weeklyRatesForDisplay().slice(0, 2);
  const nextKey = JSON.stringify(
    visibleRates.map((rate) => [
      rate.id,
      rate.label,
      rate.remainingPercent,
      rate.resetsAt,
      // Only whether a forecast exists; its wording is refreshed in place.
      Boolean(rate.exhaustsAt),
    ]),
  );
  if (nextKey === ratesRenderKey) {
    // The key deliberately omits the clock so an unchanged limit does not rebuild
    // the list every minute. The countdown text still has to catch up after the
    // drawer was folded, since the minute ticker is paused while folded.
    updateRateResetTexts();
    return;
  }

  elements.rateList.replaceChildren();
  for (const rate of visibleRates) {
    const item = document.createElement("div");
    item.className = "rate-item";
    item.dataset.rateId = rate.id;
    const label = document.createElement("span");
    label.textContent = ratePeriodLabel(rate);
    label.title = rate.label;
    const value = document.createElement("span");
    value.className = "rate-value";
    value.textContent = rateValueText(rate);
    value.title = value.textContent;
    const track = document.createElement("div");
    track.className = "rate-track";
    const fill = document.createElement("span");
    fill.style.width = `${Math.max(0, Math.min(100, rate.remainingPercent))}%`;
    fill.style.setProperty("--rate-color", rateColor(rate.remainingPercent));
    track.append(fill);
    item.append(label, value);
    // The forecast gets its own line rather than a longer value: appended inline
    // it was the first thing the ellipsis ate, and it is the actionable half.
    const estimate = formatExhaustEstimate(rate);
    if (estimate) {
      const exhaust = document.createElement("span");
      exhaust.className = "rate-exhaust";
      exhaust.textContent = estimate;
      exhaust.title = `${ratePeriodLabel(rate)} ${estimate}`;
      item.append(exhaust);
    }
    item.append(track);
    elements.rateList.append(item);
  }
  ratesRenderKey = nextKey;
}

function render(): void {
  if (selectedSessionId && !snapshot.sessions.some((session) => session.threadId === selectedSessionId)) {
    selectedSessionId = null;
  }
  const selectedSession = selectedSessionId
    ? snapshot.sessions.find((session) => session.threadId === selectedSessionId) ?? null
    : null;
  if (selectedSession && isSubtaskSession(selectedSession)) {
    selectedSessionId = rootSessionFor(selectedSession)?.threadId ?? null;
  }
  const displaySession = currentDisplaySession();
  const subtaskOnlyView = !displaySession && snapshot.sessions.some(isSubtaskSession);
  const displayMode = displaySession?.mode ?? snapshot.mode;
  const attention = currentDisplayAttention(displaySession);
  const displayPhase = displaySession?.phase ?? snapshot.phase;
  const displayDetail = displaySession?.detail ?? snapshot.detail;
  const displayElapsedMs = displaySession ? sessionElapsedMs(displaySession) : snapshot.elapsedMs;

  if (document.body.dataset.mode !== displayMode) document.body.dataset.mode = displayMode;
  const attentionKind = currentAttentionKind(attention);
  if (document.body.dataset.attention !== attentionKind) document.body.dataset.attention = attentionKind;
  announceStateTransition(displayMode, attentionKind);
  document.body.classList.toggle("expanded", expanded);
  document.body.classList.toggle("folded", folded);
  document.body.classList.toggle("subtask-only", subtaskOnlyView);
  setAriaLabel(elements.foldToggle, folded ? "노치 펼치기" : "노치 숨기기");
  elements.foldToggle.disabled = foldTransition;

  // A folded notch only shows the 14px sliver, so the drawn state above (the
  // attention glow and the fold control) is kept while the sorts, render keys,
  // and the slosh chain below are parked until the notch opens again.
  renderHub();

  if (folded && !foldTransition) {
    limitGauge.setActive(false);
    return;
  }

  setText(elements.sessionCount, String(snapshot.sessions.length));
  const rawPhase = cleanDisplayText(
    attention ? ATTENTION_KIND_LABELS[attention.kind] : displayPhase,
  ) || "작업 중";
  const rawDetail = cleanDisplayText(attention?.detail ?? displayDetail);
  const cleanPhase = localizePhase(rawPhase);
  const cleanDetail = localizeActivityText(rawDetail);
  const showActivitySummary =
    !attention && (displayMode === "thinking" || displayMode === "working");
  const activitySummary = showActivitySummary && cleanDetail ? cleanDetail : cleanPhase;
  const secondaryDetail = attention
    ? "계속하려면 Codex 열기"
    : showActivitySummary
      ? cleanPhase
      : cleanDetail;

  // Silence is reported next to the clock, never inside the phase headline: it
  // is an observation about the transcript, not a state the agent declared.
  const stallText = attention ? "" : formatStallText(displaySession?.stalledSince);
  setData(document.body, "stalled", String(Boolean(stallText)));
  setHidden(elements.stallNote, !stallText);
  setText(elements.stallNote, stallText);
  setTitle(elements.stallNote, stallText ? `${stallText} · 마지막 기록이 도구 호출입니다` : "");

  const elapsedLabel = formatDuration(displayElapsedMs);
  setText(elements.phase, activitySummary);
  setTitle(elements.phase, attention?.label ?? (showActivitySummary && rawDetail ? rawDetail : rawPhase));
  setText(elements.elapsed, elapsedLabel);
  setText(elements.detail, secondaryDetail);
  setTitle(elements.detail, secondaryDetail);
  setText(elements.reasoningDetail, cleanDetail || cleanPhase);
  setTitle(elements.reasoningDetail, rawDetail || rawPhase);
  setText(elements.currentWorkLabel, subtaskOnlyView ? "하위 작업 상태" : "현재 작업");
  setHidden(elements.modelToggle, subtaskOnlyView || isClaudeNotch());
  setHidden(elements.activityGrid, subtaskOnlyView);
  setHidden(elements.instructionForm, subtaskOnlyView);
  if (subtaskOnlyView) modelPopoverOpen = false;
  setText(elements.connectionState,
    transportError
      ? "연결 끊김"
      : subtaskOnlyView
      ? "본작업 연결 대기"
      : displaySession?.access === "localOnly"
      ? "로컬 미리보기"
      : displaySession?.access === "parent"
        ? "상위 작업으로 이동"
        : snapshot.connected
          ? "로컬 · 실시간"
          : "연결 대기");

  setHidden(elements.attentionChip, !attention);
  setText(elements.attentionChip, attention ? ATTENTION_KIND_LABELS[attention.kind] : "");
  setAriaLabel(elements.statusCore, attention
    ? attention.openThreadId
      ? `${ATTENTION_KIND_LABELS[attention.kind]}. Codex 작업 열기.`
      : `${ATTENTION_KIND_LABELS[attention.kind]}. 로컬 미리보기 전용.`
    : expanded
      ? "Codex 노치 접기"
      : "Codex 노치 펼치기");

  // Codex publishes a real quota, Claude does not — no local file carries the
  // weekly or five-hour balance. What Claude does expose is how much of the
  // context window is already spent, which is the figure that actually changes
  // Weekly quota only. Context headroom used to fill in while the quota loaded,
  // but a gauge that silently changes what it measures is worse than one that is
  // briefly empty — the number is only useful if you always know what it counts.
  const rate = primaryRate();
  const remaining = rate?.remainingPercent ?? 0;
  const hasGauge = Boolean(rate);
  // "Not known yet" and "cannot be known" must not look alike, and neither may
  // look like an almost empty limit. Claude snapshots carry no status.
  const usageStatus = snapshot.usageStatus ?? null;
  const usageState = usageStatus?.state ?? (hasGauge ? "live" : "checking");
  const exhausted = hasGauge && (rate?.reached === true || remaining <= 0);
  const statusMark = hasGauge || !usageStatus ? "" : usageState === "checking" ? "…" : "—";
  setHidden(elements.limitValue, !hasGauge && !statusMark);
  setText(elements.limitValue, hasGauge ? `${Math.round(remaining)}%` : statusMark);
  const usage = hasGauge
    ? usagePalette(exhausted ? 0 : remaining, snapshot.vendor)
    : { color: "#69727d", rgb: "105, 114, 125", band: "unknown" };
  setData(elements.limitRing, "hasRate", String(hasGauge));
  setData(elements.limitRing, "usageState", usageState);
  setData(elements.limitRing, "gaugeKind", "weekly");
  setData(elements.limitRing, "usageBand", usage.band);
  setCssVar(elements.limitRing, "--liquid-color", usage.color);
  setCssVar(elements.limitRing, "--usage-rgb", usage.rgb);

  // The liquid carries the remaining limit and the ring carries the plan, so the
  // two stop encoding the same number the way the old conic ring did.
  const liquidActiveSessions = hasGauge && remaining > 0.01 ? activeLiquidSessionCount() : 0;
  const gaugePlan = displaySession?.plan ?? [];
  useBrandMark(snapshot.vendor);
  useVendorSwitch(snapshot.vendor);
  setText(elements.footerNote, snapshot.vendor === "claude"
    ? "로컬 세션 감지 · 지시는 선택한 Claude 작업의 다음 턴으로"
    : "로컬 세션 감지 · 지시는 선택한 Codex 작업으로 전송");
  const isClaude = snapshot.vendor === "claude";
  useGaugeVessel(isClaude ? "well" : "circle");
  // Claude carries session progress on the bar's underline instead of the ring.
  const barDone = gaugePlanProgress(displaySession?.timeline ?? [], gaugePlan);
  setCssVar(elements.barProgress, "width", `${Math.round(barDone * 100)}%`);
  limitGauge.setTone(usage.color, usage.rgb);
  limitGauge.setLevel(hasGauge ? remaining / 100 : 0);
  limitGauge.setArc(
    gaugePlan.length > 0
      ? gaugePlan.filter((step) => step.status === "completed").length / gaugePlan.length
      : null,
  );
  limitGauge.setActive(liquidActiveSessions > 0);
  const rateLabel = "주간 활동량";
  const activeSessionLabel = liquidActiveSessions > 0 ? ` · 활성 세션 ${liquidActiveSessions}개` : "";
  const staleLabel = usageState === "cached" ? " (마지막 확인값)" : "";
  const gaugeText = exhausted ? `${rateLabel} 한도 도달` : `${rateLabel} ${Math.round(remaining)}% 남음`;
  const missingText = usageState === "unavailable"
    ? `주간 사용량을 확인할 수 없음${usageStatus?.reason ? ` · ${usageStatus.reason}` : ""}`
    : usageState === "checking"
      ? "주간 사용량 확인 중"
      : "이 세션 모델에 맞는 주간 한도 없음";
  setTitle(elements.limitRing, hasGauge
    ? `${gaugeText}${staleLabel}${activeSessionLabel}`
    : missingText);
  const ringState = attention
    ? "응답 필요"
    : displayMode === "complete"
      ? "세션 완료"
      : displayMode === "error"
        ? "세션 중단"
        : displayMode === "thinking" || displayMode === "working"
          ? "세션 진행 중"
          : "세션 대기 중";
  const agentLabel = isClaude ? "Claude" : "Codex";
  setAriaLabel(elements.limitRing, hasGauge
    ? `${agentLabel} ${gaugeText}${staleLabel}. ${ringState}.`
    : `${agentLabel} ${missingText}. ${ringState}.`);

  const plan = displaySession?.plan ?? [];
  const completedSteps = plan.filter((step) => step.status === "completed").length;
  const diff = displaySession?.diff ?? { added: 0, removed: 0, files: 0 };
  const hasPlan = plan.length > 0;
  const hasDiff = diff.added > 0 || diff.removed > 0;
  const showDetails = Boolean(attention) || (!hasPlan && !hasDiff);

  setHidden(elements.compactPlan, !hasPlan || Boolean(attention));
  setText(elements.compactPlanValue, `${completedSteps}/${plan.length}단계`);
  setHidden(elements.compactDiff, !hasDiff || Boolean(attention));
  setText(elements.compactAdded, String(diff.added));
  setText(elements.compactRemoved, String(diff.removed));
  setHidden(elements.detail, !showDetails);

  renderSessions();
  renderPlan(plan, displaySession?.timeline ?? []);
  renderSubagents(displaySession ?? null);
  setText(elements.diffAdded, String(diff.added));
  setText(elements.diffRemoved, String(diff.removed));
  setText(elements.diffFiles, String(diff.files));
  const liveModel = currentModelLabel(displaySession);
  setText(elements.currentModel, liveModel);
  setTitle(elements.currentModel, liveModel);
  renderRates();
  renderUsage(displaySession, subtaskOnlyView);
  renderArtifacts(subtaskOnlyView ? [] : snapshot.artifacts, "artifact-history");
  // Any extra card in the right column tightens the rhythm for all of them, so
  // the roster and the attribution panel are counted the same way artifacts are.
  document.body.classList.toggle(
    "dense-drawer",
    document.body.classList.contains("has-artifacts") ||
      !elements.subagentCard.hidden ||
      !elements.usageCard.hidden,
  );
  renderControls(displaySession);
  const nextContentFitKey = JSON.stringify([
    expanded,
    folded,
    foldTransition,
    activitySummary,
    secondaryDetail,
    elapsedLabel.replace(/\d/gu, "0"),
    hasPlan,
    completedSteps,
    plan.length,
    hasDiff,
    String(diff.added).length,
    String(diff.removed).length,
    showDetails,
    snapshot.artifacts.length,
    // The silence chip shares the compact line, so its width has to be measured.
    stallText.replace(/\d/gu, "0"),
  ]);
  if (nextContentFitKey !== contentFitRenderKey) {
    contentFitRenderKey = nextContentFitKey;
    scheduleContentFit();
  }
}

// Only elapsedMs and updatedAt move on an otherwise unchanged tick, so they are
// left out of the gate that decides between a render and a clock refresh.
function stateContentSignature(value: NotchState): string {
  return JSON.stringify({
    focused: value.focused,
    agents: value.agents.map((agent) => ({ ...agent, elapsedMs: 0, updatedAt: 0 })),
  });
}

function focusedAgent(value: NotchState): NotchSnapshot | null {
  // The hub is not drawn yet, so an unfocused state falls back to the first agent.
  const focused = value.focused
    ? value.agents.find((agent) => agent.vendor === value.focused)
    : value.agents[0];
  return focused ?? null;
}

const VENDOR_NAMES: Record<AgentVendor, string> = { codex: "CODEX", claude: "CLAUDE" };

function agentStatusColor(agent: NotchSnapshot): { color: string; rgb: string } {
  if (agent.attention) return { color: "#e0a33e", rgb: "224, 163, 62" };
  const claude = agent.vendor === "claude";
  switch (agent.mode) {
    case "thinking":
      return claude ? { color: "#d4a27f", rgb: "212, 162, 127" } : { color: "#64a8ff", rgb: "100, 168, 255" };
    case "working":
      return claude ? { color: "#d97757", rgb: "217, 119, 87" } : { color: "#64a8ff", rgb: "100, 168, 255" };
    case "waiting":
      return { color: "#e0a33e", rgb: "224, 163, 62" };
    case "complete":
      return claude ? { color: "#8aa678", rgb: "138, 166, 120" } : { color: "#66e58e", rgb: "102, 229, 142" };
    case "error":
      return claude ? { color: "#c4564a", rgb: "196, 86, 74" } : { color: "#ff5b68", rgb: "255, 91, 104" };
    default:
      return claude ? { color: "#8a857b", rgb: "138, 133, 123" } : { color: "#8e8e93", rgb: "142, 142, 147" };
  }
}

function hubPhaseText(agent: NotchSnapshot): string {
  if (agent.attention) return ATTENTION_KIND_LABELS[agent.attention.kind];
  const session = agent.sessions[0];
  const elapsed = session ? formatDuration(sessionElapsedMs(session)) : null;
  const phase = cleanDisplayText(agent.phase) || "대기 중";
  return elapsed ? `${phase} · ${elapsed}` : phase;
}

/** Timeline wins when the agent reports one; otherwise fall back to the plan. */
function gaugePlanProgress(timeline: TimelineStep[], plan: PlanStep[]): number {
  const steps = timeline.length ? timeline : plan;
  if (!steps.length) return 0;
  const done = steps.filter((step) => step.status === "completed").length;
  return done / steps.length;
}

function formatTokens(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function subagentRosterVisible(session: SessionProgress | null): boolean {
  return snapshot.vendor === "claude" && (session?.subagents.length ?? 0) > 0;
}

/**
 * Token attribution. Claude slices it by subagent type and Codex by subtask, so
 * the panel answers "where did the window go" for both.
 */
function renderUsage(session: SessionProgress | null, suppressed = false): void {
  const slices = suppressed ? [] : snapshot.usage ?? [];
  // Roster wins the strip. On the Claude side `usage` is sliced by subagent type,
  // which is the same spend the roster already lists — with state, model and
  // duration besides — so drawing both restates one number twice and pushes the
  // instruction card out of the drawer. Artifacts stay hidden for the same reason.
  const show = slices.length > 0 && !subagentRosterVisible(session);
  setHidden(elements.usageCard, !show);
  // Artifacts yield to attribution for the same reason they yield to the
  // roster: three stacked cards push the instruction row past the drawer, and
  // "where did the tokens go" is the one the user opened this panel for.
  setData(document.body, "usage", String(show));
  if (!show) {
    usageRenderKey = "";
    return;
  }

  const total = slices.reduce((sum, slice) => sum + slice.tokens, 0);
  setText(elements.usageSummary, `합계 ${formatTokens(total || null)}`);

  const nextKey = JSON.stringify(slices);
  if (nextKey === usageRenderKey) return;
  usageRenderKey = nextKey;

  const fragment = document.createDocumentFragment();
  for (const slice of slices) {
    const share = Math.max(0, Math.min(1, slice.share));
    const row = document.createElement("div");
    row.className = "usage-row";

    const bar = document.createElement("span");
    bar.className = "usage-bar";
    const fill = document.createElement("i");
    fill.className = "usage-fill";
    fill.style.width = `${Math.round(share * 100)}%`;
    const name = document.createElement("span");
    name.className = "usage-name";
    name.textContent = slice.label || slice.id;
    name.title = `${slice.label || slice.id} · ${Math.round(share * 100)}%`;
    bar.append(fill, name);

    const tokens = document.createElement("span");
    tokens.className = "usage-tokens";
    tokens.textContent = formatTokens(slice.tokens);

    row.append(bar, tokens);
    fragment.append(row);
  }
  elements.usageList.replaceChildren(fragment);
}

function renderSubagents(session: SessionProgress | null): void {
  const agents = session?.subagents ?? [];
  const show = subagentRosterVisible(session);
  setHidden(elements.subagentCard, !show);
  // The roster is the Claude notch's own panel and it competes with artifacts
  // for the same strip of drawer. Both at once overflows, and the roster is the
  // one the user opened the Claude side to see.
  setData(document.body, "subagents", String(show));
  if (!show) {
    subagentRenderKey = "";
    return;
  }

  const running = agents.filter((agent) => agent.state === "running").length;
  const total = agents.reduce((sum, agent) => sum + (agent.totalTokens ?? 0), 0);
  setText(elements.subagentSummary, `${running}기 가동 · ${formatTokens(total || null)}`);

  const nextKey = JSON.stringify(agents);
  if (nextKey === subagentRenderKey) return;
  subagentRenderKey = nextKey;

  // Token share drives the bar width, so the panel answers "how much is this one
  // costing me" at a glance rather than just listing names.
  const peak = agents.reduce((max, agent) => Math.max(max, agent.totalTokens ?? 0), 0);
  const fragment = document.createDocumentFragment();
  for (const agent of agents) {
    const row = document.createElement("div");
    row.className = "subagent-row";
    row.dataset.state = agent.state;

    const dot = document.createElement("span");
    dot.className = "subagent-dot";

    const bar = document.createElement("span");
    bar.className = "subagent-bar";
    const fill = document.createElement("i");
    fill.className = "subagent-fill";
    fill.style.width = `${peak > 0 ? Math.round(((agent.totalTokens ?? 0) / peak) * 100) : 0}%`;
    const name = document.createElement("span");
    name.className = "subagent-name";
    name.textContent = agent.label || agent.agentType;
    name.title = `${agent.agentType}${agent.durationMs ? ` · ${formatDuration(agent.durationMs)}` : ""}`;
    bar.append(fill, name);
    if (agent.model) {
      const model = document.createElement("span");
      model.className = "subagent-model";
      model.textContent = agent.model;
      bar.append(model);
    }

    const tokens = document.createElement("span");
    tokens.className = "subagent-tokens";
    tokens.textContent = formatTokens(agent.totalTokens);

    row.append(dot, bar, tokens);
    fragment.append(row);
  }
  elements.subagentList.replaceChildren(fragment);
}

function renderHub(): void {
  const showing = state.focused === null && state.agents.length > 1;
  setHidden(elements.agentHub, !showing);
  if (!showing) return;

  const key = JSON.stringify(state.agents.map((agent) => [
    agent.vendor, agent.mode, agent.attention?.kind ?? null, hubPhaseText(agent),
  ]));
  if (key === hubRenderKey) return;
  hubRenderKey = key;

  const fragment = document.createDocumentFragment();
  state.agents.forEach((agent, index) => {
    if (index > 0) {
      const divider = document.createElement("span");
      divider.className = "hub-divider";
      fragment.append(divider);
    }
    const tone = agentStatusColor(agent);
    const pod = document.createElement("button");
    pod.type = "button";
    pod.className = "hub-pod";
    pod.dataset.vendor = agent.vendor;
    if (agent.attention) pod.dataset.attention = "true";
    pod.style.setProperty("--pod-color", tone.color);
    pod.style.setProperty("--pod-rgb", tone.rgb);
    pod.append(createAgentMark(agent.vendor, 26));

    const copy = document.createElement("span");
    copy.className = "hub-copy";
    const name = document.createElement("span");
    name.className = "hub-name";
    name.textContent = VENDOR_NAMES[agent.vendor];
    const phase = document.createElement("span");
    phase.className = "hub-phase";
    phase.textContent = hubPhaseText(agent);
    copy.append(name, phase);
    pod.append(copy);

    pod.setAttribute("aria-label", `${VENDOR_NAMES[agent.vendor]} 노치 열기. ${hubPhaseText(agent)}.`);
    pod.addEventListener("click", () => void window.codexNotch.focusAgent(agent.vendor));
    fragment.append(pod);
  });
  elements.agentHub.replaceChildren(fragment);
}

function applyState(next: NotchState): void {
  state = next;
  const agent = focusedAgent(next);
  snapshot = agent ?? { ...EMPTY_SNAPSHOT };
  setData(document.body, "vendor", snapshot.vendor);
  setData(document.body, "hub", String(next.focused === null && next.agents.length > 1));
  setData(document.body, "multi", String(next.agents.length > 1));
}

function refreshElapsedTexts(): void {
  if (folded && !foldTransition) return;
  if (artifactAction && artifactAction.until <= Date.now()) {
    scheduleRender();
    return;
  }
  const displaySession = currentDisplaySession();
  const displayElapsedMs = displaySession ? sessionElapsedMs(displaySession) : snapshot.elapsedMs;
  setText(elements.elapsed, formatDuration(displayElapsedMs));
  refreshStallText();
  updateSessionTimes();
}

function scheduleRender(): void {
  if (renderFrame) return;
  renderFrame = window.requestAnimationFrame(() => {
    renderFrame = 0;
    render();
  });
}

async function setExpanded(next: boolean): Promise<void> {
  // Main refuses to expand a folded window, so applying the class here first
  // would leave the renderer drawing a drawer the window has no room for.
  if (folded && next) return;
  expanded = next;
  if (!next) modelPopoverOpen = false;
  document.body.classList.toggle("expanded", expanded);
  await window.codexNotch.toggleExpanded(expanded);
  render();
}

async function setFolded(next: boolean): Promise<void> {
  if (foldTransition || next === folded) return;
  foldTransition = true;
  elements.foldToggle.disabled = true;

  try {
    if (next) {
      if (expanded) await setExpanded(false);
      document.body.classList.add("folding-out");
      await wait(FOLD_ANIMATION_MS);
      folded = true;
      document.body.classList.remove("folding-out");
      document.body.classList.add("folded");
      await window.codexNotch.toggleFolded(true);
    } else {
      await window.codexNotch.toggleFolded(false);
      folded = false;
      document.body.classList.remove("folded");
      document.body.classList.add("folding-in");
      await wait(FOLD_ANIMATION_MS);
      document.body.classList.remove("folding-in");
    }
  } finally {
    foldTransition = false;
    render();
  }
}

function activateActivitySurface(): void {
  const displaySession = currentDisplaySession();
  const attention = currentDisplayAttention(displaySession);
  if (attention?.openThreadId) {
    void window.codexNotch.openThread(attention.openThreadId);
  } else if (attention) {
    void setExpanded(true);
  } else {
    void setExpanded(!expanded);
  }
}

async function toggleModelPopover(): Promise<void> {
  if (elements.modelToggle.disabled) return;
  if (!expanded) await setExpanded(true);
  if (!models.length) {
    await refreshModels();
    if (!models.length) return;
  }
  modelPopoverOpen = !modelPopoverOpen;
  render();
}

elements.sessionsToggle.addEventListener("click", (event) => {
  event.stopPropagation();
  void setExpanded(!expanded);
});
elements.foldToggle.addEventListener("click", () => void setFolded(!folded));
elements.brand.addEventListener("click", (event) => {
  // With a second agent present the mark is the way back to the hub; with one
  // agent it keeps its old behaviour of opening the notch.
  if (state.agents.length < 2) return;
  event.stopPropagation();
  void window.codexNotch.focusAgent(null);
});

elements.activityToggle.addEventListener("click", activateActivitySurface);
// The keyboard control is #status-core; the surrounding surface is a mouse-only
// convenience target so no button ends up nested inside another one.
elements.statusCore.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  activateActivitySurface();
});
elements.modelToggle.addEventListener("click", (event) => {
  event.stopPropagation();
  void toggleModelPopover();
});
elements.modelToggle.addEventListener("keydown", (event) => event.stopPropagation());
elements.modelPrev.addEventListener("click", () => cycleModel(-1));
elements.modelNext.addEventListener("click", () => cycleModel(1));
elements.effortPrev.addEventListener("click", () => cycleEffort(-1));
elements.effortNext.addEventListener("click", () => cycleEffort(1));
elements.instructionForm.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element) || target.closest("input, button")) return;
  elements.instructionInput.focus({ preventScroll: true });
});
elements.instructionInput.addEventListener("input", () => {
  const session = currentDisplaySession();
  const target = instructionTargetId(session);
  const busy = instructionBusy(target ? instructionStatuses.get(target)?.state : null);
  const unavailable = isClaudeNotch()
    ? !target
    : modelsLoading || Boolean(modelLoadError) || !controlPreference(session) || !target;
  elements.instructionSend.disabled = unavailable || busy || !elements.instructionInput.value.trim();
});
elements.instructionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const claudeNotch = isClaudeNotch();
  const session = currentDisplaySession();
  const preference = claudeNotch ? null : controlPreference(session);
  const threadId = instructionTargetId(session);
  const text = elements.instructionInput.value.trim();
  const busy = instructionBusy(threadId ? instructionStatuses.get(threadId)?.state : null);
  if (!session || !threadId || !text || busy) return;
  // Claude carries no model or EFFORT choice: the Stop hook resumes the session
  // exactly as the user left it.
  if (!claudeNotch && (!preference || modelsLoading || modelLoadError)) return;
  const model = preference?.model.id ?? session.model ?? "";
  const effort = preference?.effort ?? session.effort ?? "";

  instructionStatuses.set(threadId, {
    threadId,
    state: "starting",
    message: "지시 요청을 확인하는 중입니다.",
    model,
    effort,
    updatedAt: Date.now(),
  });
  render();
  try {
    const result = await window.codexNotch.sendInstruction({
      sessionId: session.threadId,
      text,
      model,
      effort,
    });
    instructionStatuses.set(threadId, {
      threadId,
      state: result.state,
      message: result.message,
      model,
      effort,
      updatedAt: Date.now(),
    });
    if (result.accepted) elements.instructionInput.value = "";
  } catch (error) {
    instructionStatuses.set(threadId, {
      threadId,
      state: "error",
      message: error instanceof Error ? error.message : "지시 전송에 실패했습니다.",
      model,
      effort,
      updatedAt: Date.now(),
    });
  }
  render();
});
elements.quitButton.addEventListener("click", () => void window.codexNotch.quit());

window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (modelPopoverOpen) {
    modelPopoverOpen = false;
    render();
  } else if (expanded) {
    void setExpanded(false);
  }
});

window.addEventListener("resize", scheduleContentFit);

window.codexNotch.onState((next) => {
  const signature = stateContentSignature(next);
  const elapsedOnly = signature === stateSignature;
  applyState(next);
  stateSignature = signature;
  if (elapsedOnly) {
    refreshElapsedTexts();
    return;
  }
  scheduleRender();
});

window.codexNotch.onInstructionStatus((status) => {
  if (status.threadId) instructionStatuses.set(status.threadId, status);
  // App Server failures before any instruction was sent carry no thread, and
  // dropping them here is exactly the case where the user most needs to know.
  else if (status.state === "error") transportError = status.message;
  if (status.threadId && status.state !== "error") transportError = null;
  scheduleRender();
});

// The main process owns folded/expanded across restarts and can change them from
// the tray. Without this the window would be sized for one state while the
// renderer drew another, leaving the transparent remainder eating clicks.
window.codexNotch.onViewState((state) => {
  if (foldTransition) return;
  if (state.expanded !== expanded) {
    expanded = state.expanded;
    if (!expanded) modelPopoverOpen = false;
    document.body.classList.toggle("expanded", expanded);
  }
  if (state.folded !== folded) {
    folded = state.folded;
    document.body.classList.toggle("folded", folded);
    document.body.classList.remove("folding-in", "folding-out");
  }
  render();
});

window.setInterval(refreshMinuteTexts, MINUTE_TEXT_REFRESH_MS);

void window.codexNotch.getState().then((initial) => {
  applyState(initial);
  stateSignature = stateContentSignature(initial);
  render();
});
