import path from "node:path";
import { spawnSync } from "node:child_process";
import { app, BrowserWindow, ipcMain, powerMonitor, screen, shell } from "electron";
import type { InstructionRequest, InstructionStatus, NotchSnapshot } from "../shared/contracts";
import { InstructionController } from "./codex/instruction-controller";
import { CodexService } from "./codex/codex-service";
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
const TOPMOST_LEVEL = "floating";
const WINDOW_GUARD_INTERVAL_MS = 1_500;

let mainWindow: BrowserWindow | null = null;
let notifier: NotchNotifier | null = null;
let expanded = false;
let folded = false;
let quitting = false;
let windowGuard: NodeJS.Timeout | null = null;
let windowRecovery: NodeJS.Timeout | null = null;
const codexService = new CodexService();
const instructionController = new InstructionController(codexService);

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

function companionRuntime(argv: readonly string[] = process.argv): CompanionRuntime {
  return {
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    appPath: app.getAppPath(),
    argv,
  };
}

function configureLoginLaunch(): void {
  const spec = loginLaunchSpec(companionRuntime());
  if (!spec) return;

  try {
    app.setLoginItemSettings({
      openAtLogin: true,
      enabled: true,
      name: spec.name,
      path: spec.path,
      args: spec.args,
    });
    let observed = app.getLoginItemSettings({ path: spec.path, args: spec.args });
    let registryFallback = false;
    if (!observed.openAtLogin || !observed.executableWillLaunchAtLogin) {
      registryFallback = installWindowsLoginFallback(spec);
      observed = app.getLoginItemSettings({ path: spec.path, args: spec.args });
    }
    console.info("Codex Notch login launch", {
      active:
        (observed.openAtLogin && observed.executableWillLaunchAtLogin) || registryFallback,
      method: registryFallback ? "registry-fallback" : "electron",
    });
  } catch (error: unknown) {
    console.error("Unable to configure Codex Notch login launch", error);
  }
}

function installWindowsLoginFallback(spec: LoginLaunchSpec): boolean {
  const result = spawnSync(
    "reg.exe",
    [
      "ADD",
      WINDOWS_RUN_KEY,
      "/v",
      spec.name,
      "/t",
      "REG_SZ",
      "/d",
      windowsLoginCommand(spec),
      "/f",
    ],
    { windowsHide: true, encoding: "utf8" },
  );
  if (result.status === 0) return true;
  console.error("Unable to install the Codex Notch registry fallback", result.stderr.trim());
  return false;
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
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

function applyWindowShape(window: BrowserWindow): void {
  if (process.platform !== "win32" && process.platform !== "linux") return;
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

let recoveryShouldRaise = false;

function scheduleWindowRecovery(delay = 0, forceRaise = false): void {
  recoveryShouldRaise ||= forceRaise;
  if (quitting || windowRecovery) return;
  windowRecovery = setTimeout(() => {
    windowRecovery = null;
    const shouldRaise = recoveryShouldRaise;
    recoveryShouldRaise = false;
    ensureWindow(shouldRaise);
  }, delay);
}

function enforceWindowPresence(forceRaise = false): void {
  if (quitting || !app.isReady()) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    scheduleWindowRecovery();
    return;
  }

  const window = mainWindow;
  let recovered = false;
  if (window.isMinimized()) {
    window.restore();
    recovered = true;
  }
  if (!window.isAlwaysOnTop()) {
    window.setAlwaysOnTop(true, TOPMOST_LEVEL);
    recovered = true;
  }
  recovered = reposition() || recovered;
  if (!window.isVisible() && !window.webContents.isLoading()) {
    window.showInactive();
    recovered = true;
  }
  if (forceRaise || recovered) window.moveTop();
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
  recoveryShouldRaise = false;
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
    },
  });

  window.setAlwaysOnTop(true, TOPMOST_LEVEL);
  window.setMovable(false);
  window.setMenuBarVisibility(false);
  applyWindowShape(window);
  window.loadFile(path.join(__dirname, "../renderer/index.html"));
  window.once("ready-to-show", () => {
    window.showInactive();
    enforceWindowPresence(true);
  });
  window.on("hide", () => scheduleWindowRecovery(25, true));
  window.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    scheduleWindowRecovery(0, true);
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
    scheduleWindowRecovery();
  });
  let rendererRecoveryPending = false;
  const recoverRenderer = (): void => {
    if (quitting || rendererRecoveryPending) return;
    rendererRecoveryPending = true;
    setTimeout(() => {
      rendererRecoveryPending = false;
      if (quitting) return;
      if (window.isDestroyed()) scheduleWindowRecovery();
      else window.reload();
    }, 250);
  };
  window.on("unresponsive", recoverRenderer);
  window.webContents.on("render-process-gone", recoverRenderer);
  return window;
}

function ensureWindow(forceRaise = false): BrowserWindow | null {
  if (quitting || !app.isReady()) return null;
  let created = false;
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow();
    created = true;
  }
  enforceWindowPresence(forceRaise || created);
  return mainWindow;
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.setAppUserModelId("dev.codexnotch.windows");
  app.commandLine.appendSwitch("disable-renderer-backgrounding");

  app.whenReady().then(() => {
    mainWindow = createWindow();
    configureLoginLaunch();
    notifier = new NotchNotifier((threadId) => void openThread(threadId));

    codexService.on("snapshot", (snapshot: NotchSnapshot) => {
      mainWindow?.webContents.send("notch:snapshot", snapshot);
      notifier?.handle(snapshot);
    });
    instructionController.on("status", (status: InstructionStatus) => {
      mainWindow?.webContents.send("notch:instruction-status", status);
    });
    codexService.start();
    startWindowGuard();
    launchCodexCompanion(process.argv);

    screen.on("display-added", () => reposition());
    screen.on("display-removed", () => reposition());
    screen.on("display-metrics-changed", () => reposition());
    powerMonitor.on("resume", () => enforceWindowPresence(true));
    powerMonitor.on("unlock-screen", () => enforceWindowPresence(true));

    ipcMain.handle("notch:get-snapshot", () => codexService.snapshot());
    ipcMain.handle("notch:get-models", (_event, force: unknown) =>
      instructionController.models(force === true));
    ipcMain.handle("notch:send-instruction", (_event, value: unknown) =>
      instructionController.submit(instructionRequest(value)));
    ipcMain.handle("notch:set-expanded", (_event, value: unknown) => {
      if (folded) return;
      expanded = value === true;
      reposition();
    });
    ipcMain.handle("notch:set-folded", (_event, value: unknown) => {
      folded = value === true;
      if (folded) expanded = false;
      reposition();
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
      ensureWindow(true);
      launchCodexCompanion(commandLine);
    });
  });

  app.on("activate", () => ensureWindow(true));

  app.on("before-quit", () => {
    quitting = true;
    stopWindowGuard();
    notifier?.dispose();
    notifier = null;
    codexService.stop();
    instructionController.dispose();
  });

  app.on("window-all-closed", () => scheduleWindowRecovery());
}
