const EMPTY_SNAPSHOT: NotchSnapshot = {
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
  compactPlan: document.querySelector<HTMLElement>("#compact-plan")!,
  compactPlanValue: document.querySelector<HTMLElement>("#compact-plan-value")!,
  compactDiff: document.querySelector<HTMLElement>("#compact-diff")!,
  compactAdded: document.querySelector<HTMLElement>("#compact-added")!,
  compactRemoved: document.querySelector<HTMLElement>("#compact-removed")!,
  elapsed: document.querySelector<HTMLElement>("#elapsed")!,
  compactLine: document.querySelector<HTMLElement>("#compact-line")!,
  detail: document.querySelector<HTMLElement>("#detail")!,
  limitRing: document.querySelector<HTMLElement>("#limit-ring")!,
  limitLiquid: document.querySelector<HTMLElement>("#limit-liquid")!,
  limitValue: document.querySelector<HTMLElement>("#limit-value")!,
  connectionState: document.querySelector<HTMLElement>("#connection-state")!,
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

const PHASE_LABELS: Record<string, string> = {
  ready: "준비됨",
  thinking: "생각 중",
  working: "작업 중",
  waiting: "대기 중",
  complete: "완료",
  stopped: "중단됨",
  exec: "명령 실행",
  "exec command": "명령 실행",
  "apply patch": "파일 수정",
  "update plan": "계획 갱신",
  "view image": "이미지 확인",
  "write stdin": "명령 입력",
  "request user input": "사용자 응답 대기",
  "web run": "웹 작업",
  wait: "대기 중",
};

const SYSTEM_TEXT_LABELS: Record<string, string> = {
  "Waiting for Codex activity": "Codex 작업을 기다리는 중",
  "Codex is reading the task": "Codex가 작업을 읽는 중",
  "Task finished": "작업 완료",
  "Task complete": "작업 완료",
  "Session stopped": "세션 중단됨",
  "Codex resumed the task": "Codex가 작업을 재개함",
  interrupted: "중단됨",
};

const ACTIVITY_TEXT_LABELS: Record<string, string> = {
  "Refining folded and expanded state logic": "접기·펼치기 상태 로직을 다듬는 중",
  "Recapturing final visual output": "최종 화면을 다시 캡처하는 중",
  "Re-reading missing files": "누락된 파일을 다시 읽는 중",
  "Planning smoke test execution": "스모크 테스트 실행을 계획하는 중",
  "Auditing delegated Codex output": "위임된 Codex 결과를 점검하는 중",
  "Verifying sequential summary and session access": "순차 요약과 세션 접근을 검증하는 중",
  "Reviewing session status rendering and validating responsive summary measurements across multiple active task states without omitting the current operation or clipping any visible words":
    "여러 활성 작업 상태에서 현재 작업과 문구가 누락되거나 잘리지 않는지 반응형 요약 표시를 검토하는 중",
  Inspect: "확인",
  Build: "구현",
  Test: "테스트",
  Verify: "검증",
};

const ACTIVITY_PREFIXES: Array<[RegExp, string, string]> = [
  [/^Planning\s+(.+)$/iu, "$1을 계획하는 중", "현재 작업을 계획하는 중"],
  [/^Reviewing\s+(.+)$/iu, "$1을 검토하는 중", "현재 작업을 검토하는 중"],
  [/^Refining\s+(.+)$/iu, "$1을 다듬는 중", "현재 작업을 다듬는 중"],
  [/^Auditing\s+(.+)$/iu, "$1을 점검하는 중", "현재 작업을 점검하는 중"],
  [/^Inspecting\s+(.+)$/iu, "$1을 확인하는 중", "현재 작업을 확인하는 중"],
  [/^Implementing\s+(.+)$/iu, "$1을 구현하는 중", "현재 작업을 구현하는 중"],
  [/^Verifying\s+(.+)$/iu, "$1을 검증하는 중", "현재 작업을 검증하는 중"],
  [/^Testing\s+(.+)$/iu, "$1을 테스트하는 중", "현재 작업을 테스트하는 중"],
  [/^Running\s+(.+)$/iu, "$1을 실행하는 중", "현재 작업을 실행하는 중"],
  [/^Updating\s+(.+)$/iu, "$1을 갱신하는 중", "현재 작업을 갱신하는 중"],
  [/^Fixing\s+(.+)$/iu, "$1을 수정하는 중", "현재 작업을 수정하는 중"],
  [/^Analyzing\s+(.+)$/iu, "$1을 분석하는 중", "현재 작업을 분석하는 중"],
  [/^Searching\s+(.+)$/iu, "$1을 검색하는 중", "현재 작업을 검색하는 중"],
  [/^Reading\s+(.+)$/iu, "$1을 읽는 중", "현재 자료를 읽는 중"],
  [/^Preparing\s+(.+)$/iu, "$1을 준비하는 중", "현재 작업을 준비하는 중"],
  [/^Checking\s+(.+)$/iu, "$1을 확인하는 중", "현재 작업을 확인하는 중"],
  [/^Capturing\s+(.+)$/iu, "$1을 캡처하는 중", "현재 화면을 캡처하는 중"],
  [/^Recapturing\s+(.+)$/iu, "$1을 다시 캡처하는 중", "현재 화면을 다시 캡처하는 중"],
  [/^Re-reading\s+(.+)$/iu, "$1을 다시 읽는 중", "관련 자료를 다시 읽는 중"],
  [/^Rechecking\s+(.+)$/iu, "$1을 다시 확인하는 중", "현재 작업을 다시 확인하는 중"],
  [/^Revalidating\s+(.+)$/iu, "$1을 다시 검증하는 중", "현재 작업을 다시 검증하는 중"],
  [/^Applying\s+(.+)$/iu, "$1을 적용하는 중", "변경 사항을 적용하는 중"],
  [/^Adding\s+(.+)$/iu, "$1을 추가하는 중", "필요한 항목을 추가하는 중"],
  [/^Creating\s+(.+)$/iu, "$1을 만드는 중", "필요한 항목을 만드는 중"],
  [/^Patching\s+(.+)$/iu, "$1을 수정하는 중", "파일을 수정하는 중"],
  [/^Translating\s+(.+)$/iu, "$1을 번역하는 중", "문구를 한글화하는 중"],
  [/^Localizing\s+(.+)$/iu, "$1을 한글화하는 중", "문구를 한글화하는 중"],
  [/^Optimizing\s+(.+)$/iu, "$1을 최적화하는 중", "성능을 최적화하는 중"],
  [/^Measuring\s+(.+)$/iu, "$1을 측정하는 중", "성능을 측정하는 중"],
  [/^Validating\s+(.+)$/iu, "$1을 검증하는 중", "현재 작업을 검증하는 중"],
  [/^Rebuilding\s+(.+)$/iu, "$1을 다시 빌드하는 중", "앱을 다시 빌드하는 중"],
  [/^Launching\s+(.+)$/iu, "$1을 실행하는 중", "앱을 실행하는 중"],
  [/^Restoring\s+(.+)$/iu, "$1을 복구하는 중", "상태를 복구하는 중"],
];

const ACTIVITY_TERM_LABELS: Array<[RegExp, string]> = [
  [/folded and expanded/giu, "접기·펼치기"],
  [/state logic/giu, "상태 로직"],
  [/session access/giu, "세션 접근"],
  [/session status/giu, "세션 상태"],
  [/activity details/giu, "작업 상세"],
  [/delegated Codex output/giu, "위임된 Codex 결과"],
  [/local event stream/giu, "로컬 이벤트 흐름"],
  [/smoke test execution/giu, "스모크 테스트 실행"],
  [/render performance/giu, "렌더링 성능"],
  [/Korean labels/giu, "한글 문구"],
  [/final visual output/giu, "최종 화면"],
  [/missing fil(?:e|es|\.\.\.)?/giu, "누락된 파일"],
  [/dynamic Korean fallback/giu, "동적 한글 표시"],
  [/optimized renderer/giu, "최적화된 렌더러"],
  [/detailed drawer/giu, "상세창"],
];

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
let contentFitRenderKey = "";
let snapshotSignature = "";
let artifactsNewestUpdatedAt = 0;
let liveAnnouncedAt = 0;
let liveAnnounceTimer = 0;
let pendingAnnouncement: { message: string; level: "status" | "alert" } | null = null;
let lastAnnouncedMessage = "";
let lastAnnouncedMode: NotchSnapshot["mode"] | null = null;
let lastAnnouncedAttention: AttentionKind | null = null;
let modelPopoverOpen = false;
let modelsLoading = true;
let modelsRefreshing = false;
let modelLoadError: string | null = null;
let models: ModelOption[] = [];
const controlPreferences = new Map<string, { model: string; effort: string }>();
const instructionStatuses = new Map<string, InstructionStatus>();
let artifactAction: {
  sessionId: string;
  message: string;
  state: "working" | "success" | "error";
  until: number;
} | null = null;

const FOLD_ANIMATION_MS = 280;
const MODEL_REFRESH_MS = 60_000;
const MINUTE_TEXT_REFRESH_MS = 60_000;
const LIVE_ANNOUNCE_MIN_INTERVAL_MS = 5_000;
const LIQUID_WAVE_PATTERN_COUNT = 4;
const LIQUID_MAX_MOTION_SESSIONS = 8;
const BASE_PHASE_FONT_SIZE = 12;
const MIN_PHASE_FONT_SIZE = 8.5;
const measureCanvas = document.createElement("canvas");
const measureContext = measureCanvas.getContext("2d");
let lastLiquidWavePattern = 0;
let liquidSloshTimer = 0;
let liquidMotionSessionCount = 0;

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

function localizeActivityText(value: string): string {
  const systemText = localizeSystemText(value);
  const exact = ACTIVITY_TEXT_LABELS[systemText];
  if (exact) return exact;
  if (/[가-힣]/u.test(systemText)) return systemText;

  for (const [pattern, template, fallback] of ACTIVITY_PREFIXES) {
    const match = systemText.match(pattern);
    if (!match?.[1]) continue;
    let subject = match[1];
    for (const [term, replacement] of ACTIVITY_TERM_LABELS) {
      subject = subject.replace(term, replacement);
    }
    const unrecognizedEnglish = subject
      .replace(/\b(?:Codex|GPT|GitHub|Windows|Electron|DOM|JSONL|UI|API|X)\b/giu, "")
      .match(/[A-Za-z]{2,}/u);
    if (unrecognizedEnglish) return fallback;
    return template.replace("$1", subject);
  }
  const localizedPhase = localizePhase(systemText);
  return localizedPhase === systemText && /[A-Za-z]{2,}/u.test(systemText)
    ? "Codex 작업 진행 중"
    : localizedPhase;
}

function isWeeklyRate(rate: RateLimitView): boolean {
  return Boolean(
    (rate.windowMinutes !== null && rate.windowMinutes >= 7 * 24 * 60) ||
    / · weekly$/iu.test(rate.label),
  );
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

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}시간 ${minutes}분`;
  return `${minutes}분 ${String(seconds).padStart(2, "0")}초`;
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

function primaryRate(): RateLimitView | null {
  return snapshot.rateLimits.find(isWeeklyRate) ?? null;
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

function renderControls(session: SessionProgress | null): void {
  const preference = controlPreference(session);
  const targetThreadId = session?.openThreadId ?? null;
  const status = targetThreadId ? instructionStatuses.get(targetThreadId) : null;
  const localOnly = Boolean(session && !targetThreadId);
  const busy = status?.state === "queued" || status?.state === "starting" || status?.state === "running";
  const activeSession = Boolean(
    session && (session.mode === "thinking" || session.mode === "working" || session.mode === "waiting"),
  );
  const unavailable = modelsLoading || Boolean(modelLoadError) || !preference || localOnly;
  const controlsLocked = unavailable || busy;

  elements.modelToggle.disabled = controlsLocked;
  elements.modelToggle.setAttribute("aria-expanded", String(modelPopoverOpen && !controlsLocked));
  elements.modelPrev.disabled = controlsLocked || models.length < 2;
  elements.modelNext.disabled = controlsLocked || models.length < 2;
  const effortCount = preference?.model.supportedReasoningEfforts.length ?? 0;
  elements.effortPrev.disabled = controlsLocked || effortCount < 2;
  elements.effortNext.disabled = controlsLocked || effortCount < 2;
  setText(elements.modelValue, preference?.model.displayName ?? (modelsLoading ? "불러오는 중" : "사용 불가"));
  setText(elements.effortValue, preference?.effort.toUpperCase() ?? "—");
  setText(elements.controlSummary,
    preference ? `${preference.model.displayName} · ${preference.effort.toUpperCase()}` : "제어할 Codex 작업 없음");

  elements.instructionInput.disabled = false;
  elements.instructionSend.disabled = unavailable || busy || !elements.instructionInput.value.trim();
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

  const message = modelLoadError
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
  row.className = [
    "session-row",
    isSelected ? "selected" : "",
    session.threadId === primaryRoot?.threadId ? "primary" : "",
    session.access === "localOnly" ? "local-only" : "",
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
  // The elapsed time lives in its own node so the fast path can refresh it
  // without rebuilding the row.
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

function renderPlan(plan: PlanStep[]): void {
  const completed = plan.filter((step) => step.status === "completed").length;
  setText(elements.planProgress, `${completed}/${plan.length}`);
  const nextKey = JSON.stringify(plan);
  if (nextKey === planRenderKey) return;

  elements.planList.replaceChildren();
  if (!plan.length) {
    elements.planList.className = "plan-list empty-state";
    elements.planList.textContent = "진행 중인 계획 없음";
    planRenderKey = nextKey;
    return;
  }
  elements.planList.className = "plan-list";
  for (const step of plan.slice(0, 5)) {
    const item = document.createElement("div");
    item.className = `plan-step ${step.status}`;
    item.textContent = localizeActivityText(step.label);
    elements.planList.append(item);
  }
  planRenderKey = nextKey;
}

function usagePalette(remaining: number): { color: string; rgb: string; band: string } {
  if (remaining <= 10) return { color: "#ff5d73", rgb: "255, 93, 115", band: "critical" };
  if (remaining <= 20) return { color: "#ffb340", rgb: "255, 179, 64", band: "low" };
  if (remaining <= 60) return { color: "#5fcbbb", rgb: "95, 203, 187", band: "medium" };
  return { color: "#91abc5", rgb: "145, 171, 197", band: "high" };
}

function nextLiquidWavePattern(): number {
  let pattern = Math.floor(Math.random() * LIQUID_WAVE_PATTERN_COUNT) + 1;
  if (pattern === lastLiquidWavePattern) {
    pattern = (pattern % LIQUID_WAVE_PATTERN_COUNT) + 1;
  }
  return pattern;
}

function liquidMotionProfile(activeSessions: number): {
  durationMs: number;
  x: number;
  y: number;
  tilt: number;
  stretch: number;
  compress: number;
} {
  const intensity = Math.max(1, Math.min(LIQUID_MAX_MOTION_SESSIONS, Math.floor(activeSessions)));
  const step = intensity - 1;
  return {
    durationMs: Math.max(620, 1_600 - step * 140),
    x: 1.8 + step * 0.45,
    y: 1.1 + step * 0.25,
    tilt: 3 + step * 0.65,
    stretch: 1.035 + step * 0.01,
    compress: 0.975 - step * 0.008,
  };
}

function setLiquidMotionProfile(activeSessions: number): number {
  const profile = liquidMotionProfile(activeSessions);
  const cssNumber = (value: number): string => String(Number(value.toFixed(3)));
  setCssVar(elements.limitRing, "--liquid-slosh-duration", `${profile.durationMs}ms`);
  setCssVar(elements.limitRing, "--slosh-x", `${cssNumber(profile.x)}px`);
  setCssVar(elements.limitRing, "--slosh-x-neg", `${cssNumber(-profile.x)}px`);
  setCssVar(elements.limitRing, "--slosh-y", `${cssNumber(profile.y)}px`);
  setCssVar(elements.limitRing, "--slosh-y-neg", `${cssNumber(-profile.y)}px`);
  setCssVar(elements.limitRing, "--slosh-tilt", `${cssNumber(profile.tilt)}deg`);
  setCssVar(elements.limitRing, "--slosh-tilt-neg", `${cssNumber(-profile.tilt)}deg`);
  setCssVar(elements.limitRing, "--slosh-stretch", cssNumber(profile.stretch));
  setCssVar(elements.limitRing, "--slosh-compress", cssNumber(profile.compress));
  return profile.durationMs;
}

function stopLiquidSlosh(): void {
  window.clearTimeout(liquidSloshTimer);
  liquidSloshTimer = 0;
  elements.limitRing.classList.remove("liquid-sloshing");
  delete elements.limitRing.dataset.wave;
}

function triggerLiquidSlosh(): void {
  if (liquidMotionSessionCount <= 0) {
    stopLiquidSlosh();
    return;
  }

  const pattern = nextLiquidWavePattern();
  lastLiquidWavePattern = pattern;
  window.clearTimeout(liquidSloshTimer);
  elements.limitRing.classList.remove("liquid-sloshing");
  void elements.limitLiquid.offsetWidth;
  elements.limitRing.dataset.wave = String(pattern);
  elements.limitRing.classList.add("liquid-sloshing");
  const durationMs = liquidMotionProfile(liquidMotionSessionCount).durationMs;
  liquidSloshTimer = window.setTimeout(() => {
    liquidSloshTimer = 0;
    if (liquidMotionSessionCount > 0) triggerLiquidSlosh();
  }, durationMs);
}

function updateLiquidMotion(activeSessions: number): void {
  const nextCount = Math.max(0, Math.floor(activeSessions));
  const countChanged = nextCount !== liquidMotionSessionCount;
  liquidMotionSessionCount = nextCount;
  setData(elements.limitRing, "activeSessions", String(nextCount));

  if (nextCount === 0) {
    setData(elements.limitRing, "liquidMotion", "idle");
    stopLiquidSlosh();
    return;
  }

  setData(elements.limitRing, "liquidMotion", "active");
  setData(elements.limitRing, "liquidIntensity", String(Math.min(nextCount, LIQUID_MAX_MOTION_SESSIONS)));
  setLiquidMotionProfile(nextCount);
  if (countChanged || liquidSloshTimer === 0) triggerLiquidSlosh();
}

function activeLiquidSessionCount(): number {
  const activeSessions = snapshot.sessions.filter(
    (session) => session.mode === "thinking" || session.mode === "working",
  ).length;
  if (activeSessions > 0) return activeSessions;
  return snapshot.mode === "thinking" || snapshot.mode === "working" ? 1 : 0;
}

function updateLiquidUsage(remaining: number | null): void {
  if (remaining === null) {
    setData(elements.limitRing, "hasRate", "false");
    setData(elements.limitRing, "liquidEmpty", "true");
    setCssVar(elements.limitRing, "--liquid-level", "0%");
    return;
  }

  const level = Math.max(0, Math.min(100, remaining));
  setData(elements.limitRing, "hasRate", "true");
  setData(elements.limitRing, "liquidEmpty", String(level <= 0.01));
  setCssVar(elements.limitRing, "--liquid-level", `${level}%`);
}

function rateColor(remaining: number): string {
  return usagePalette(remaining).color;
}

function rateValueText(rate: RateLimitView): string {
  if (!rate.resetsAt) return `${Math.round(rate.remainingPercent)}% 남음`;
  const reset = formatReset(rate);
  return `${Math.round(rate.remainingPercent)}% 남음 · ${reset}${reset === "충전 중" ? "" : " 후 충전"}`;
}

// The reset countdown is the only minute-scale text in the card, so it is
// refreshed in place instead of keeping a minute bucket in the render key.
function updateRateResetTexts(): void {
  const ratesById = new Map(snapshot.rateLimits.map((rate) => [rate.id, rate]));
  for (const item of elements.rateList.querySelectorAll<HTMLElement>(".rate-item")) {
    const rate = item.dataset.rateId ? ratesById.get(item.dataset.rateId) : null;
    const value = item.querySelector<HTMLElement>(".rate-value");
    if (!rate || !value) continue;
    const text = rateValueText(rate);
    setText(value, text);
    setTitle(value, text);
  }
}

function refreshMinuteTexts(): void {
  if (folded && !foldTransition) return;
  updateRateResetTexts();
  if (!artifactsNewestUpdatedAt || artifactAction) return;
  setText(elements.artifactsStatus, formatArtifactAge(artifactsNewestUpdatedAt));
}

function renderRates(): void {
  const visibleRates = [...snapshot.rateLimits]
    .sort((left, right) => Number(isWeeklyRate(right)) - Number(isWeeklyRate(left)))
    .slice(0, 2);
  const nextKey = JSON.stringify(
    visibleRates.map((rate) => [rate.id, rate.label, rate.remainingPercent, rate.resetsAt]),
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
    item.append(label, value, track);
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
  if (folded && !foldTransition) {
    updateLiquidMotion(0);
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

  const elapsedLabel = formatDuration(displayElapsedMs);
  setText(elements.phase, activitySummary);
  setTitle(elements.phase, attention?.label ?? (showActivitySummary && rawDetail ? rawDetail : rawPhase));
  setText(elements.elapsed, elapsedLabel);
  setText(elements.detail, secondaryDetail);
  setTitle(elements.detail, secondaryDetail);
  setText(elements.reasoningDetail, cleanDetail || cleanPhase);
  setTitle(elements.reasoningDetail, rawDetail || rawPhase);
  setText(elements.currentWorkLabel, subtaskOnlyView ? "하위 작업 상태" : "현재 작업");
  setHidden(elements.modelToggle, subtaskOnlyView);
  setHidden(elements.activityGrid, subtaskOnlyView);
  setHidden(elements.instructionForm, subtaskOnlyView);
  if (subtaskOnlyView) modelPopoverOpen = false;
  setText(elements.connectionState,
    subtaskOnlyView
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

  const rate = primaryRate();
  const remaining = rate?.remainingPercent ?? 0;
  setHidden(elements.limitValue, !rate);
  setText(elements.limitValue, rate ? `${Math.round(remaining)}%` : "");
  const usage = rate ? usagePalette(remaining) : { color: "#69727d", rgb: "105, 114, 125", band: "unknown" };
  const usageProgress = `${Math.max(0, Math.min(100, remaining))}%`;
  setCssVar(elements.limitRing, "--usage-progress", usageProgress);
  setCssVar(elements.limitRing, "--usage-color", usage.color);
  setCssVar(elements.limitRing, "--usage-rgb", usage.rgb);
  setData(elements.limitRing, "usageBand", usage.band);
  updateLiquidUsage(rate ? remaining : null);
  const liquidActiveSessions = rate && remaining > 0.01 ? activeLiquidSessionCount() : 0;
  updateLiquidMotion(liquidActiveSessions);
  const rateLabel = rate ? ratePeriodLabel(rate) : "사용량";
  const activeSessionLabel = liquidActiveSessions > 0 ? ` · 활성 세션 ${liquidActiveSessions}개` : "";
  setTitle(elements.limitRing, rate
    ? `${rateLabel} ${Math.round(remaining)}% 남음${activeSessionLabel}`
    : "사용량 정보 대기 중");
  const ringState = attention
    ? "응답 필요"
    : displayMode === "complete"
      ? "세션 완료"
      : displayMode === "error"
        ? "세션 중단"
        : displayMode === "thinking" || displayMode === "working"
          ? "세션 진행 중"
          : "세션 대기 중";
  setAriaLabel(elements.limitRing, rate
    ? `Codex ${rateLabel} ${Math.round(remaining)}% 남음. ${ringState}.`
    : `사용량 정보 대기 중. ${ringState}.`);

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
  renderPlan(plan);
  setText(elements.diffAdded, String(diff.added));
  setText(elements.diffRemoved, String(diff.removed));
  setText(elements.diffFiles, String(diff.files));
  const liveModel = currentModelLabel(displaySession);
  setText(elements.currentModel, liveModel);
  setTitle(elements.currentModel, liveModel);
  renderRates();
  renderArtifacts(subtaskOnlyView ? [] : snapshot.artifacts, "artifact-history");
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
  ]);
  if (nextContentFitKey !== contentFitRenderKey) {
    contentFitRenderKey = nextContentFitKey;
    scheduleContentFit();
  }
}

// Only elapsedMs and updatedAt move on an otherwise unchanged tick, so they are
// left out of the gate that decides between a render and a clock refresh.
function snapshotContentSignature(value: NotchSnapshot): string {
  return JSON.stringify({ ...value, elapsedMs: 0, updatedAt: 0 });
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
  modelPopoverOpen = !modelPopoverOpen;
  render();
}

elements.sessionsToggle.addEventListener("click", (event) => {
  event.stopPropagation();
  void setExpanded(!expanded);
});
elements.foldToggle.addEventListener("click", () => void setFolded(!folded));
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
  const target = session?.openThreadId ?? null;
  const preference = controlPreference(session);
  const state = target ? instructionStatuses.get(target)?.state : null;
  const busy = state === "queued" || state === "starting" || state === "running";
  const unavailable = modelsLoading || Boolean(modelLoadError) || !preference || !target;
  elements.instructionSend.disabled = unavailable || busy || !elements.instructionInput.value.trim();
});
elements.instructionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const session = currentDisplaySession();
  const preference = controlPreference(session);
  const threadId = session?.openThreadId;
  const text = elements.instructionInput.value.trim();
  const state = threadId ? instructionStatuses.get(threadId)?.state : null;
  const busy = state === "queued" || state === "starting" || state === "running";
  if (!session || !threadId || !preference || !text || busy || modelsLoading || modelLoadError) return;

  instructionStatuses.set(threadId, {
    threadId,
    state: "starting",
    message: "지시 요청을 확인하는 중입니다.",
    model: preference.model.id,
    effort: preference.effort,
    updatedAt: Date.now(),
  });
  render();
  try {
    const result = await window.codexNotch.sendInstruction({
      sessionId: session.threadId,
      text,
      model: preference.model.id,
      effort: preference.effort,
    });
    instructionStatuses.set(threadId, {
      threadId,
      state: result.state,
      message: result.message,
      model: preference.model.id,
      effort: preference.effort,
      updatedAt: Date.now(),
    });
    if (result.accepted) elements.instructionInput.value = "";
  } catch (error) {
    instructionStatuses.set(threadId, {
      threadId,
      state: "error",
      message: error instanceof Error ? error.message : "지시 전송에 실패했습니다.",
      model: preference.model.id,
      effort: preference.effort,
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

window.codexNotch.onSnapshot((next) => {
  const signature = snapshotContentSignature(next);
  const elapsedOnly = signature === snapshotSignature;
  snapshot = next;
  snapshotSignature = signature;
  if (elapsedOnly) {
    refreshElapsedTexts();
    return;
  }
  scheduleRender();
});

window.codexNotch.onInstructionStatus((status) => {
  if (status.threadId) instructionStatuses.set(status.threadId, status);
  scheduleRender();
});

void refreshModels();
window.setInterval(() => void refreshModels(false), MODEL_REFRESH_MS);
window.setInterval(refreshMinuteTexts, MINUTE_TEXT_REFRESH_MS);

void window.codexNotch.getSnapshot().then((initial) => {
  snapshot = initial;
  snapshotSignature = snapshotContentSignature(initial);
  render();
});
