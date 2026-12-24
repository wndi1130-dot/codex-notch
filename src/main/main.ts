import path from "node:path";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  powerMonitor,
  screen,
  shell,
  Tray,
} from "electron";
import type {
  AgentVendor,
  InstructionRequest,
  InstructionResult,
  InstructionStatus,
  NotchSnapshot,
  NotchState,
  NotchViewState,
} from "../shared/contracts";
import { InstructionController } from "./codex/instruction-controller";
import { CodexService } from "./codex/codex-service";
import { ClaudeService, claudeUsageCacheFile } from "./claude/claude-service";
import { ClaudeSessionStore } from "./claude/claude-session-store";
import { ClaudeUsageReader, claudeUsageLogFile } from "./claude/claude-usage";
import {
  claudeHome,
  clear as clearClaudeInstruction,
  enqueue as enqueueClaudeInstruction,
  isExpired as claudeInstructionExpired,
  isNotchHookInstalled,
  MAX_CLAUDE_INSTRUCTION_LENGTH,
  peek as peekClaudeInstruction,
  type EnqueueRejection,
} from "./claude/claude-instruction-queue";
import { buildNotchState, notchStateSignature } from "./notch-state";
import { startUpdater, type UpdaterHandle } from "./updater";
import {
  clearRuntimeMarker,
  runtimeMarkerPath,
  writeRuntimeMarker,
  RUNTIME_MARKER_HEARTBEAT_MS,
} from "./runtime-marker";
import {
  desktopShortcutPath,
  shortcutSpec,
  startMenuShortcutPath,
  startupShortcutPath,
  SHORTCUT_NAME,
} from "./shortcuts";
import {
  loginLaunchSpec,
  shouldLaunchCodex,
  WINDOWS_RUN_KEY,
  windowsLoginCommand,
  type LoginLaunchSpec,
  type CompanionRuntime,
} from "./companion";
import { NotchNotifier } from "./notifier";

const COLLAPSED_SIZE = { width: 500, height: 90 };
const EXPANDED_SIZE = { width: 790, height: 470 };
// Windows clamps a frameless BrowserWindow to 38 DIP high. Keep the visual
// handle smaller and shape the window so its transparent lower area does not
// intercept clicks intended for the app underneath.
const FOLDED_SIZE = { width: 56, height: 38 };
const FOLDED_VISIBLE_HEIGHT = 14;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Not "floating": on Windows Electron parks the macOS dock-level names
// right behind the taskbar. Whenever a full-screen or maximised app took the
// taskbar out of the topmost band, the notch was dragged out with it and every
// 5s guard pass re-parked it there, so it stayed buried (09-28, WS_EX_TOPMOST
// off for minutes). "screen-saver" is a plain HWND_TOPMOST on Windows.
const TOPMOST_LEVEL = "screen-saver";
// Event handlers (hide, closed, display-*, powerMonitor) drive immediate
// recovery, so the periodic guard only has to act as a slow safety net.
const WINDOW_GUARD_INTERVAL_MS = 5_000;
const MOVE_TOP_COOLDOWN_MS = 60_000;
// Fractional DPI scaling reports bounds a pixel or two off the requested rect.
const BOUNDS_TOLERANCE_PX = 2;
const RENDERER_RETRY_DELAYS_MS = [250, 1_000, 4_000];
const RENDERER_RETRY_LIMIT = 5;
const PREFERENCES_FILE = "notch-preferences.json";
const TRAY_ICON_SIZE = 16;
const CLAUDE_QUEUE_POLL_MS = 2_000;
const NOTIFIER_RECHECK_MS = 30_000;
const QUIET_SHORT_MS = 30 * 60_000;
const QUIET_LONG_MS = 2 * 60 * 60_000;
const CLAUDE_INSTRUCTION_REJECTIONS: Record<EnqueueRejection, string> = {
  invalidSession: "이 Claude 세션에는 지시를 보낼 수 없습니다.",
  empty: "지시 내용을 입력하세요.",
  tooLong: `간단 지시는 ${MAX_CLAUDE_INSTRUCTION_LENGTH}자까지 입력할 수 있습니다.`,
};

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let notifier: NotchNotifier | null = null;
let updater: UpdaterHandle | null = null;
let expanded = false;
let folded = false;
let quitting = false;
// Set only when the user hides the notch on purpose (tray menu or window close).
let userHidden = false;
let lastMoveTopAt = 0;
let appliedShapeFolded: boolean | null = null;
let windowGuard: NodeJS.Timeout | null = null;
let windowRecovery: NodeJS.Timeout | null = null;
let markerHeartbeat: NodeJS.Timeout | null = null;
let claudeQueueWatch: NodeJS.Timeout | null = null;
let quietTimer: NodeJS.Timeout | null = null;
const codexService = new CodexService();
const claudeUsageLog = claudeUsageLogFile();
const claudeService = new ClaudeService(new ClaudeSessionStore(), new ClaudeUsageReader({ log: claudeUsageLog }), {
  usageCache: claudeUsageCacheFile(),
  usageLog: claudeUsageLog,
});
const instructionController = new InstructionController(codexService);
// One slot per agent. Codex fills its own; the Claude service takes the other.
const agentSnapshots = new Map<AgentVendor, NotchSnapshot>();
// What the user picked, not what is drawn — a forced single-agent focus is never
// written back here, or adding the second agent would skip the hub.
let focusedVendor: AgentVendor | null = null;
let lastStateSignature = "";

interface NotchPreferences {
  launchAtLogin: boolean;
  folded: boolean;
  expanded: boolean;
  /** Epoch until which toasts stay muted, or null while notifications are on. */
  quietUntil: number | null;
}

const DEFAULT_PREFERENCES: NotchPreferences = {
  // An always-on notch that does not come back after a reboot is not a notch.
  // What made the old behaviour wrong was that it was silent and could not be
  // switched off, not that it was on: the tray toggle and a visible Startup
  // shortcut answer that, so the default returns to on.
  launchAtLogin: true,
  folded: false,
  expanded: false,
  quietUntil: null,
};
let preferences: NotchPreferences = { ...DEFAULT_PREFERENCES };

function preferencesPath(): string {
  return path.join(app.getPath("userData"), PREFERENCES_FILE);
}

function storedQuietUntil(value: unknown, now: number): number | null {
  // A mute that expired while the notch was closed is simply over.
  return typeof value === "number" && Number.isFinite(value) && value > now ? value : null;
}

/**
 * Folding is a "get out of my way for a minute" gesture, not a setting. Carrying
 * it across a restart meant a relaunched notch came back as a 14px sliver, which
 * is indistinguishable from not having started at all — the whole reason the user
 * clicked the launcher. The drawer is transient for the same reason.
 */
function loadPreferences(): NotchPreferences {
  try {
    const stored = JSON.parse(readFileSync(preferencesPath(), "utf8")) as Record<string, unknown>;
    return {
      launchAtLogin: stored.launchAtLogin === true,
      folded: false,
      expanded: false,
      quietUntil: storedQuietUntil(stored.quietUntil, Date.now()),
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

function savePreferences(): void {
  try {
    const file = preferencesPath();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(preferences, null, 2)}\n`, "utf8");
  } catch (error: unknown) {
    console.error("Unable to persist the Codex Notch preferences", error);
  }
}

function instructionRequest(value: unknown): InstructionRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("지시 요청 형식이 올바르지 않습니다.");
  }
  const request = value as Record<string, unknown>;
  for (const key of ["sessionId", "text", "model", "effort"] as const) {
    if (typeof request[key] !== "string") throw new Error(`지시 요청의 ${key} 값이 올바르지 않습니다.`);
  }
  return {
    sessionId: request.sessionId as string,
    text: request.text as string,
    model: request.model as string,
    effort: request.effort as string,
  };
}

function agentVendor(value: unknown): AgentVendor | null {
  return value === "codex" || value === "claude" ? value : null;
}

function sendInstructionStatus(status: InstructionStatus): void {
  mainWindow?.webContents.send("notch:instruction-status", status);
}

/** Which agent owns a session id, read off the snapshot that lists it. */
function sessionVendor(sessionId: string): AgentVendor | null {
  for (const [vendor, snapshot] of agentSnapshots) {
    if (snapshot.sessions.some((session) => session.threadId === sessionId)) return vendor;
  }
  return null;
}

// The hook deletes the queue file the moment it hands the text over, so the file
// disappearing is the only delivery signal the notch can observe.
const pendingClaudeInstructions = new Map<string, number>();

function pollClaudeInstructions(): void {
  const home = claudeHome();
  const now = Date.now();
  for (const [sessionId, queuedAt] of pendingClaudeInstructions) {
    const entry = peekClaudeInstruction(home, sessionId);
    if (!entry || entry.queuedAt !== queuedAt) {
      pendingClaudeInstructions.delete(sessionId);
      sendInstructionStatus({
        threadId: sessionId,
        state: "completed",
        message: "Claude에 지시를 전달했습니다.",
        model: null,
        effort: null,
        updatedAt: now,
      });
      continue;
    }
    if (!claudeInstructionExpired(entry, now)) continue;
    pendingClaudeInstructions.delete(sessionId);
    clearClaudeInstruction(home, sessionId);
    sendInstructionStatus({
      threadId: sessionId,
      state: "error",
      message: "예약한 지시가 전달되지 않아 취소했습니다.",
      model: null,
      effort: null,
      updatedAt: now,
    });
  }
  if (!pendingClaudeInstructions.size) stopClaudeQueueWatch();
}

function startClaudeQueueWatch(): void {
  if (claudeQueueWatch) return;
  claudeQueueWatch = setInterval(pollClaudeInstructions, CLAUDE_QUEUE_POLL_MS);
}

function stopClaudeQueueWatch(): void {
  if (claudeQueueWatch) clearInterval(claudeQueueWatch);
  claudeQueueWatch = null;
}

/**
 * Claude Code has no control pipe and no listening port, so nothing can push into
 * a running session. Its `Stop` hook is the one non-invasive way in: the notch
 * writes the instruction to a queue file and the hook feeds it to the next turn.
 */
function submitClaudeInstruction(request: InstructionRequest): InstructionResult {
  const publish = (result: InstructionResult): InstructionResult => {
    sendInstructionStatus({
      threadId: request.sessionId,
      state: result.state,
      message: result.message,
      model: request.model || null,
      effort: request.effort || null,
      updatedAt: Date.now(),
    });
    return result;
  };

  const home = claudeHome();
  // Without the hook the queue file is never read, so an accepted instruction
  // would silently go nowhere.
  if (!isNotchHookInstalled(home)) {
    return publish({
      accepted: false,
      state: "blocked",
      message: "노치 훅이 설치되지 않았습니다.",
    });
  }

  let result;
  try {
    result = enqueueClaudeInstruction(home, request.sessionId, request.text, Date.now());
  } catch (error: unknown) {
    return publish({
      accepted: false,
      state: "error",
      message: error instanceof Error
        ? `지시를 예약하지 못했습니다: ${error.message}`
        : "지시를 예약하지 못했습니다.",
    });
  }
  if (!result.ok) {
    return publish({
      accepted: false,
      state: "error",
      message: CLAUDE_INSTRUCTION_REJECTIONS[result.reason],
    });
  }

  pendingClaudeInstructions.set(request.sessionId, result.entry.queuedAt);
  startClaudeQueueWatch();
  return publish({ accepted: true, state: "queued", message: "다음 턴에 전달됩니다." });
}

function notchState(): NotchState {
  return buildNotchState(agentSnapshots, focusedVendor, Date.now());
}

function publishNotchState(): void {
  const state = notchState();
  // A focused agent that disappeared drops the pick for good, so a later reinstall
  // returns to the hub instead of silently reclaiming the window.
  if (focusedVendor && !state.agents.some((agent) => agent.vendor === focusedVendor)) {
    focusedVendor = null;
  }
  const signature = notchStateSignature(state);
  if (signature === lastStateSignature) return;
  lastStateSignature = signature;
  mainWindow?.webContents.send("notch:state", state);
}

function companionRuntime(argv: readonly string[] = process.argv): CompanionRuntime {
  return {
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    appPath: app.getAppPath(),
    argv,
  };
}

function localAppDataRoot(): string {
  return process.env.LOCALAPPDATA ?? path.join(app.getPath("appData"), "..", "Local");
}

function shortcutTargets(autoStart: boolean): {
  spec: ReturnType<typeof shortcutSpec>;
  startMenu: string;
  startup: string;
  desktop: string;
} | null {
  const spec = shortcutSpec(companionRuntime(), autoStart);
  if (!spec) return null;
  const appData = app.getPath("appData");
  return {
    spec,
    startMenu: startMenuShortcutPath(appData),
    startup: startupShortcutPath(appData),
    desktop: desktopShortcutPath(app.getPath("desktop")),
  };
}

function writeShortcut(filePath: string, autoStart: boolean): boolean {
  const targets = shortcutTargets(autoStart);
  if (!targets?.spec) return false;
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    return shell.writeShortcutLink(filePath, "create", {
      target: targets.spec.target,
      args: targets.spec.args,
      cwd: targets.spec.workingDirectory,
      description: targets.spec.description,
      icon: app.isPackaged ? targets.spec.target : path.join(__dirname, "../renderer/codex-logo.png"),
      iconIndex: 0,
    });
  } catch (error: unknown) {
    console.error("Unable to write the Codex Notch shortcut", filePath, error);
    return false;
  }
}

function removeShortcut(filePath: string): void {
  try {
    rmSync(filePath, { force: true });
  } catch (error: unknown) {
    console.error("Unable to remove the Codex Notch shortcut", filePath, error);
  }
}

/**
 * Quitting the notch used to leave no way back: it runs unpackaged, so there was
 * no Start menu entry and no icon anywhere. These two shortcuts are that way back
 * and are rewritten on every start so a moved checkout cannot orphan them.
 */
function ensureLauncherShortcuts(): void {
  // Only the installed copy owns the launcher. Running from a checkout used to
  // repoint the Start menu, desktop and Startup shortcuts at the working tree,
  // which then broke as soon as that tree moved or the developer was offline.
  if (!app.isPackaged) return;
  const targets = shortcutTargets(false);
  if (!targets) return;
  writeShortcut(targets.startMenu, false);
  writeShortcut(targets.desktop, false);
}

function configureLoginLaunch(): void {
  if (!app.isPackaged) return;
  const targets = shortcutTargets(true);
  if (!targets) return;
  const written = writeShortcut(targets.startup, true);
  console.info("Codex Notch login launch", { active: written, method: "startup-shortcut" });
}

function clearLoginLaunch(): void {
  if (!app.isPackaged) return;
  const targets = shortcutTargets(true);
  if (targets) removeShortcut(targets.startup);
  // Older builds registered a Run value instead; drop it so the two mechanisms
  // cannot disagree about whether autostart is on.
  removeWindowsLoginFallback();
}

/** True when either mechanism — current or legacy — would start the notch. */
function loginLaunchInstalled(): boolean {
  const targets = shortcutTargets(true);
  if (targets && existsSync(targets.startup)) return true;
  if (process.platform !== "win32") return false;
  const result = spawnSync("reg.exe", ["QUERY", WINDOWS_RUN_KEY, "/v", SHORTCUT_NAME], {
    windowsHide: true,
    encoding: "utf8",
  });
  return result.status === 0;
}

function removeWindowsLoginFallback(): boolean {
  if (process.platform !== "win32") return false;
  const result = spawnSync("reg.exe", ["DELETE", WINDOWS_RUN_KEY, "/v", SHORTCUT_NAME, "/f"], {
    windowsHide: true,
    encoding: "utf8",
  });
  // reg.exe also fails when the value is simply absent, which is the wanted state.
  return result.status === 0;
}

function setLaunchAtLogin(enabled: boolean): void {
  preferences.launchAtLogin = enabled;
  savePreferences();
  if (enabled) configureLoginLaunch();
  else clearLoginLaunch();
  refreshTrayMenu();
}

function quietRemainingMs(now = Date.now()): number {
  return preferences.quietUntil === null ? 0 : Math.max(0, preferences.quietUntil - now);
}

function quietRemainingLabel(remainingMs: number): string {
  const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  if (minutes < 60) return `${minutes}분 남음`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}시간 ${rest}분 남음` : `${hours}시간 남음`;
}

/** Push the current mute to the notifier and arm the timer that redraws the tray. */
function applyQuietHours(): void {
  const remaining = quietRemainingMs();
  if (!remaining && preferences.quietUntil !== null) {
    preferences.quietUntil = null;
    savePreferences();
  }
  notifier?.setQuietUntil(preferences.quietUntil);
  if (quietTimer) clearTimeout(quietTimer);
  quietTimer = null;
  // The mute lapses on its own inside the notifier; the timer exists only so the
  // tray label stops claiming time that has already run out.
  if (!remaining) return;
  quietTimer = setTimeout(() => {
    quietTimer = null;
    applyQuietHours();
    refreshTrayMenu();
  }, remaining + 250);
  quietTimer.unref();
}

function setQuietHours(durationMs: number | null): void {
  preferences.quietUntil = durationMs === null ? null : Date.now() + durationMs;
  savePreferences();
  applyQuietHours();
  refreshTrayMenu();
}

function launchCodexCompanion(argv: readonly string[]): void {
  if (!shouldLaunchCodex(companionRuntime(argv))) return;
  void shell.openExternal("codex://").catch((error: unknown) => {
    console.error("Unable to launch the Codex companion", error);
  });
}

function currentSize(): { width: number; height: number } {
  if (folded) return FOLDED_SIZE;
  return expanded ? EXPANDED_SIZE : COLLAPSED_SIZE;
}

function topCenterBounds(): Electron.Rectangle {
  const display = screen.getPrimaryDisplay();
  const size = currentSize();
  return {
    x: Math.round(display.bounds.x + (display.bounds.width - size.width) / 2),
    y: display.bounds.y,
    width: size.width,
    height: size.height,
  };
}

function sameBounds(left: Electron.Rectangle, right: Electron.Rectangle): boolean {
  return (
    Math.abs(left.x - right.x) <= BOUNDS_TOLERANCE_PX &&
    Math.abs(left.y - right.y) <= BOUNDS_TOLERANCE_PX &&
    Math.abs(left.width - right.width) <= BOUNDS_TOLERANCE_PX &&
    Math.abs(left.height - right.height) <= BOUNDS_TOLERANCE_PX
  );
}

function applyWindowShape(window: BrowserWindow): void {
  if (process.platform !== "win32" && process.platform !== "linux") return;
  if (appliedShapeFolded === folded) return;
  appliedShapeFolded = folded;
  window.setShape(
    folded
      ? [{ x: 0, y: 0, width: FOLDED_SIZE.width, height: FOLDED_VISIBLE_HEIGHT }]
      : [],
  );
}

function reposition(): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const nextBounds = topCenterBounds();
  const moved = !sameBounds(mainWindow.getBounds(), nextBounds);
  if (moved) mainWindow.setBounds(nextBounds, false);
  applyWindowShape(mainWindow);
  return moved;
}

function viewState(): NotchViewState {
  return { folded, expanded };
}

function sendViewState(target: BrowserWindow | null = mainWindow): void {
  if (!target || target.isDestroyed()) return;
  target.webContents.send("notch:view-state", viewState());
}

function applyViewState(nextFolded: boolean, nextExpanded: boolean, push: boolean): void {
  folded = nextFolded;
  claudeService.setFolded(folded);
  codexService.setFolded(folded);
  expanded = nextFolded ? false : nextExpanded;
  preferences.folded = folded;
  preferences.expanded = expanded;
  savePreferences();
  reposition();
  if (push) sendViewState();
  refreshTrayMenu();
}

// `deliberate` marks a gesture the user just made — a shortcut relaunch, a tray
// click. The cooldown exists to stop the guard from stealing z-order on its own,
// not to ignore the user.
function raiseWindow(window: BrowserWindow, deliberate = false): void {
  const now = Date.now();
  if (!deliberate && now - lastMoveTopAt < MOVE_TOP_COOLDOWN_MS) return;
  lastMoveTopAt = now;
  window.moveTop();
}

function scheduleWindowRecovery(delay = 0): void {
  if (quitting || userHidden || windowRecovery) return;
  windowRecovery = setTimeout(() => {
    windowRecovery = null;
    ensureWindow();
  }, delay);
}

function enforceWindowPresence(forceRaise = false): void {
  if (quitting || userHidden || !app.isReady()) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    scheduleWindowRecovery();
    return;
  }

  const window = mainWindow;
  if (window.isMinimized()) window.restore();
  // `isAlwaysOnTop()` reports the flag Electron stored, not where Windows put
  // the window. A full-screen app, a shell restart or an elevated prompt can
  // drop a topmost window below ordinary windows while leaving the flag — and
  // the WS_EX_TOPMOST bit — untouched, which is exactly the state the notch got
  // stuck in: running, painting, and buried under a maximised window with no
  // way to notice. Re-assert the level on every pass instead of asking. It is
  // one SetWindowPos with SWP_NOACTIVATE, so it costs nothing and never takes
  // focus.
  window.setAlwaysOnTop(true, TOPMOST_LEVEL);
  reposition();
  if (!window.isVisible() && !window.webContents.isLoading()) window.showInactive();
  // Re-asserting the level restores the topmost invariant, but nothing inside
  // it climbs back over a window that took the top of the band. The cooldown
  // was written for exactly this pass — a bounded raise the guard owns — and
  // was never wired to it, which left the guard with no way to recover at all.
  raiseWindow(window, forceRaise);
}

function startWindowGuard(): void {
  if (windowGuard) return;
  windowGuard = setInterval(enforceWindowPresence, WINDOW_GUARD_INTERVAL_MS);
}

function stopWindowGuard(): void {
  if (windowGuard) clearInterval(windowGuard);
  if (windowRecovery) clearTimeout(windowRecovery);
  windowGuard = null;
  windowRecovery = null;
}

/**
 * The launcher hook reads this file to decide whether to start the notch, and a
 * single write at start-up is not enough to keep it honest: one failed write
 * leaves the marker naming a run that ended days ago, and a crash leaves a pid
 * Windows is free to hand to something else. Beating it keeps the file's age,
 * not its pid, the thing the reader trusts.
 */
function writeMarkerBeat(startedAt: number): void {
  writeRuntimeMarker(runtimeMarkerPath(localAppDataRoot()), {
    pid: process.pid,
    startedAt,
    heartbeatAt: Date.now(),
  });
}

function startMarkerHeartbeat(startedAt: number): void {
  if (markerHeartbeat) return;
  writeMarkerBeat(startedAt);
  markerHeartbeat = setInterval(() => writeMarkerBeat(startedAt), RUNTIME_MARKER_HEARTBEAT_MS);
  // A beat is bookkeeping, not work: it must never hold an idle machine awake.
  markerHeartbeat.unref();
}

function stopMarkerHeartbeat(): void {
  if (markerHeartbeat) clearInterval(markerHeartbeat);
  markerHeartbeat = null;
}

function setNotchHidden(hidden: boolean): void {
  userHidden = hidden;
  if (hidden) {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  } else {
    const window = ensureWindow();
    if (window) raiseWindow(window, true);
  }
  refreshTrayMenu();
}

function trayIcon(): Electron.NativeImage | null {
  const icon = nativeImage.createFromPath(path.join(__dirname, "../renderer/codex-logo.png"));
  // An empty image still constructs a Tray, which would leave an invisible entry
  // that `close` hides into. Better to have no tray and let `close` quit.
  return icon.isEmpty() ? null : icon.resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE });
}

function refreshTrayMenu(): void {
  if (!tray) return;
  const quietRemaining = quietRemainingMs();
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: userHidden ? "노치 보이기" : "노치 숨기기",
      click: () => setNotchHidden(!userHidden),
    },
    {
      label: folded ? "펼치기" : "접기",
      click: () => applyViewState(!folded, expanded, true),
    },
  ];
  if (quietRemaining) {
    template.push({
      label: `알림 꺼짐 · ${quietRemainingLabel(quietRemaining)}`,
      enabled: false,
    });
  }
  template.push({
    label: "알림 30분 끄기",
    click: () => setQuietHours(QUIET_SHORT_MS),
  });
  template.push({
    label: "알림 2시간 끄기",
    click: () => setQuietHours(QUIET_LONG_MS),
  });
  if (quietRemaining) {
    template.push({
      label: "알림 켜기",
      click: () => setQuietHours(null),
    });
  }
  template.push({
    label: "로그인 시 자동 시작",
    type: "checkbox",
    checked: preferences.launchAtLogin,
    click: (item) => setLaunchAtLogin(item.checked),
  });
  template.push({ type: "separator" });
  template.push({
    label: "종료",
    click: () => app.quit(),
  });
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createTray(): void {
  if (tray) return;
  const icon = trayIcon();
  if (!icon) {
    console.error("Codex Notch tray icon asset is missing; closing the window will quit");
    return;
  }
  try {
    tray = new Tray(icon);
  } catch (error: unknown) {
    console.error("Unable to create the Codex Notch tray icon", error);
    return;
  }
  tray.setToolTip("Codex Notch");
  tray.on("click", () => tray?.popUpContextMenu());
  refreshTrayMenu();
}

async function openThread(threadId: string): Promise<void> {
  if (!THREAD_ID.test(threadId)) throw new Error("Invalid Codex thread id");
  await shell.openExternal(`codex://threads/${encodeURIComponent(threadId)}`);
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    ...topCenterBounds(),
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The instruction box takes short commands; the dictionaries only cost memory.
      spellcheck: false,
    },
  });

  window.setAlwaysOnTop(true, TOPMOST_LEVEL);
  window.setMovable(false);
  window.setMenuBarVisibility(false);
  appliedShapeFolded = null;
  applyWindowShape(window);
  window.loadFile(path.join(__dirname, "../renderer/index.html"));
  window.once("ready-to-show", () => {
    if (userHidden) return;
    window.showInactive();
    enforceWindowPresence(true);
  });
  window.on("hide", () => {
    if (userHidden) return;
    scheduleWindowRecovery(25);
  });
  window.on("close", (event) => {
    if (quitting) return;
    // Without a tray there would be no way back, so let the close finish.
    if (!tray) {
      quitting = true;
      app.quit();
      return;
    }
    event.preventDefault();
    setNotchHidden(true);
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
    scheduleWindowRecovery();
  });
  let rendererRecoveryPending = false;
  let rendererRecoveryAttempts = 0;
  let rendererRecoveryAbandoned = false;
  const recoverRenderer = (): void => {
    if (quitting || rendererRecoveryPending) return;
    if (rendererRecoveryAttempts >= RENDERER_RETRY_LIMIT) {
      if (!rendererRecoveryAbandoned) {
        rendererRecoveryAbandoned = true;
        console.error("Codex Notch stopped reloading the renderer after repeated failures");
      }
      return;
    }
    const delay = RENDERER_RETRY_DELAYS_MS[
      Math.min(rendererRecoveryAttempts, RENDERER_RETRY_DELAYS_MS.length - 1)
    ] ?? 250;
    rendererRecoveryAttempts += 1;
    rendererRecoveryPending = true;
    setTimeout(() => {
      rendererRecoveryPending = false;
      if (quitting) return;
      if (window.isDestroyed()) scheduleWindowRecovery();
      else window.reload();
    }, delay);
  };
  window.webContents.on("did-finish-load", () => {
    rendererRecoveryAttempts = 0;
    rendererRecoveryAbandoned = false;
    sendViewState(window);
  });
  window.on("unresponsive", recoverRenderer);
  window.webContents.on("render-process-gone", recoverRenderer);
  return window;
}

function ensureWindow(forceRaise = false): BrowserWindow | null {
  if (quitting || userHidden || !app.isReady()) return null;
  if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow();
  enforceWindowPresence(forceRaise);
  return mainWindow;
}

// The notch is a small always-on-top strip that idles most of the day, and the
// GPU process alone held ~90MB of private memory to composite it. Software
// compositing draws the same transparent, shaped window for a fraction of that.
app.disableHardwareAcceleration();

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.setAppUserModelId("dev.codexnotch.windows");

  app.whenReady().then(() => {
    const hadPreferences = existsSync(preferencesPath());
    preferences = loadPreferences();
    if (!hadPreferences) {
      // Adopt whatever is already installed rather than overruling it. A previous
      // build's registration is the user's answer to this question, and clearing
      // it here is exactly what left the notch dead after a reboot.
      preferences.launchAtLogin = loginLaunchInstalled() || DEFAULT_PREFERENCES.launchAtLogin;
      savePreferences();
    }
    folded = preferences.folded;
    claudeService.setFolded(folded);
    codexService.setFolded(folded);
    expanded = preferences.expanded;
    // Always present, so quitting is never a one-way door.
    ensureLauncherShortcuts();
    // Lets a session hook decide in microseconds whether the notch is already up.
    startMarkerHeartbeat(Date.now());
    if (preferences.launchAtLogin) configureLoginLaunch();
    else clearLoginLaunch();
    mainWindow = createWindow();
    createTray();
    notifier = new NotchNotifier((threadId) => void openThread(threadId));
    applyQuietHours();
    refreshTrayMenu();

    codexService.on("snapshot", (snapshot: NotchSnapshot) => {
      agentSnapshots.set(snapshot.vendor, snapshot);
      publishNotchState();
      notifier?.handle(snapshot);
    });
    instructionController.on("status", (status: InstructionStatus) => {
      sendInstructionStatus(status);
    });
    // Claude is the agent that runs long with subagents attached, so leaving it
    // out of the notification path was the bigger gap of the two.
    claudeService.on("snapshot", (snapshot: NotchSnapshot) => {
      agentSnapshots.set(snapshot.vendor, snapshot);
      publishNotchState();
      notifier?.handle(snapshot);
    });
    agentSnapshots.set("codex", codexService.snapshot());
    agentSnapshots.set("claude", claudeService.snapshot());
    codexService.start();
    claudeService.start();
    instructionController.startUsageTelemetry();
    // Snapshots are pushed only on change, but a stall notice fires once enough
    // quiet time has passed — which is exactly when nothing changes.
    setInterval(() => {
      notifier?.handle(codexService.snapshot());
      notifier?.handle(claudeService.snapshot());
    }, NOTIFIER_RECHECK_MS).unref();
    // Quiet by design: it downloads in the background and installs on quit.
    updater = startUpdater(app.isPackaged, (message) => console.info("Codex Notch update", message));
    startWindowGuard();
    launchCodexCompanion(process.argv);

    screen.on("display-added", () => reposition());
    screen.on("display-removed", () => reposition());
    screen.on("display-metrics-changed", () => reposition());
    powerMonitor.on("resume", () => enforceWindowPresence());
    powerMonitor.on("unlock-screen", () => enforceWindowPresence());

    ipcMain.handle("notch:get-state", () => notchState());
    ipcMain.handle("notch:focus-agent", (_event, value: unknown) => {
      focusedVendor = agentVendor(value);
      publishNotchState();
    });
    ipcMain.handle("notch:get-models", (_event, force: unknown) =>
      instructionController.models(force === true));
    ipcMain.handle("notch:send-instruction", (_event, value: unknown) => {
      const request = instructionRequest(value);
      return sessionVendor(request.sessionId) === "claude"
        ? submitClaudeInstruction(request)
        : instructionController.submit(request);
    });
    ipcMain.handle("notch:set-expanded", (_event, value: unknown) => {
      if (folded) return;
      applyViewState(false, value === true, false);
    });
    ipcMain.handle("notch:set-folded", (_event, value: unknown) => {
      applyViewState(value === true, expanded, false);
    });
    ipcMain.handle("notch:open-thread", (_event, threadId: unknown) => {
      if (typeof threadId !== "string") throw new Error("Thread id must be a string");
      return openThread(threadId);
    });
    ipcMain.handle("notch:open-artifact", async (_event, filePath: unknown) => {
      if (typeof filePath !== "string") {
        return { ok: false, message: "산출물 경로가 올바르지 않습니다." };
      }
      const artifact = codexService.artifact(filePath);
      if (!artifact) {
        return { ok: false, message: "현재 산출물 목록에서 파일을 찾을 수 없습니다." };
      }
      const error = await shell.openPath(artifact.path);
      return error
        ? { ok: false, message: `파일을 열 수 없습니다: ${error}` }
        : { ok: true, message: `${artifact.name} 파일을 열었습니다.` };
    });
    ipcMain.handle("notch:reveal-artifact", (_event, filePath: unknown) => {
      if (typeof filePath !== "string") {
        return { ok: false, message: "산출물 경로가 올바르지 않습니다." };
      }
      const artifact = codexService.artifact(filePath);
      if (!artifact) {
        return { ok: false, message: "현재 산출물 목록에서 파일을 찾을 수 없습니다." };
      }
      shell.showItemInFolder(artifact.path);
      return { ok: true, message: `${artifact.name} 위치를 열었습니다.` };
    });
    ipcMain.handle("notch:quit", () => app.quit());
  });

  app.on("second-instance", (_event, commandLine) => {
    void app.whenReady().then(() => {
      userHidden = false;
      refreshTrayMenu();
      ensureWindow(true);
      launchCodexCompanion(commandLine);
    });
  });

  app.on("activate", () => ensureWindow());

  app.on("before-quit", () => {
    quitting = true;
    updater?.dispose();
    updater = null;
    stopMarkerHeartbeat();
    clearRuntimeMarker(runtimeMarkerPath(localAppDataRoot()));
    stopWindowGuard();
    stopClaudeQueueWatch();
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = null;
    notifier?.dispose();
    notifier = null;
    codexService.stop();
    claudeService.stop();
    instructionController.dispose();
    tray?.destroy();
    tray = null;
  });

  app.on("window-all-closed", () => scheduleWindowRecovery());
}
