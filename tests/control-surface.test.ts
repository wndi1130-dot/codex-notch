import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

test("ships an independent sessions arrow and a logo-to-ring activity surface", async () => {
  const rendererRoot = path.resolve(__dirname, "..", "src", "renderer");
  const [html, renderer, styles] = await Promise.all([
    readFile(path.join(rendererRoot, "index.html"), "utf8"),
    readFile(path.join(rendererRoot, "app.js"), "utf8"),
    readFile(path.join(rendererRoot, "styles.css"), "utf8"),
  ]);

  assert.match(html, /id="activity-toggle"[\s\S]*class="brand"[\s\S]*id="status-core"[\s\S]*id="limit-ring"/);
  assert.match(renderer, /sessionsToggle\.addEventListener\("click", \(event\)[\s\S]*event\.stopPropagation\(\)/);
  assert.match(renderer, /modelToggle\.addEventListener\("click", \(event\)[\s\S]*event\.stopPropagation\(\)/);
  assert.match(renderer, /activityToggle\.addEventListener\("click", activateActivitySurface\)/);
  assert.match(styles, /\.activity-toggle\s*\{[\s\S]*grid-template-columns: 56px minmax\(0, 1fr\) 54px/);
});

test("pins the notch at top center without a draggable window region", async () => {
  const projectRoot = path.resolve(__dirname, "..");
  const [main, styles] = await Promise.all([
    readFile(path.join(projectRoot, "src", "main", "main.js"), "utf8"),
    readFile(path.join(projectRoot, "src", "renderer", "styles.css"), "utf8"),
  ]);

  assert.match(main, /movable:\s*false/);
  assert.match(main, /setMovable\(false\)/);
  // "floating" parks the window behind the taskbar on Windows and lost the
  // topmost band whenever the taskbar did.
  assert.match(main, /TOPMOST_LEVEL = "screen-saver"/);
  assert.match(main, /setBounds\(nextBounds, false\)/);
  assert.doesNotMatch(main, /window\.on\("blur"[\s\S]{0,120}moveTop/);
  assert.match(main, /display\.bounds\.x \+ \(display\.bounds\.width - size\.width\) \/ 2/);
  assert.match(styles, /\.notch-bar\s*\{[\s\S]*-webkit-app-region:\s*no-drag/);
  assert.doesNotMatch(styles, /\.notch-bar\s*\{[\s\S]{0,220}-webkit-app-region:\s*drag/);
});

test("limits the folded window hit area to the compact visible handle", async () => {
  const projectRoot = path.resolve(__dirname, "..");
  const [main, styles] = await Promise.all([
    readFile(path.join(projectRoot, "src", "main", "main.js"), "utf8"),
    readFile(path.join(projectRoot, "src", "renderer", "styles.css"), "utf8"),
  ]);

  assert.match(main, /FOLDED_SIZE = \{ width: 56, height: 38 \}/);
  assert.match(main, /FOLDED_VISIBLE_HEIGHT = 14/);
  assert.match(main, /window\.setShape\([\s\S]*FOLDED_SIZE\.width[\s\S]*FOLDED_VISIBLE_HEIGHT[\s\S]*:\s*\[\]/);
  assert.match(styles, /body\.folded \.notch\s*\{[\s\S]*height:\s*14px/);
  assert.match(styles, /body\.folded \.fold-toggle\s*\{[\s\S]*height:\s*14px/);
});

test("keeps the collapsed notch width fixed regardless of summary length", async () => {
  const projectRoot = path.resolve(__dirname, "..");
  const [main, preload, renderer] = await Promise.all([
    readFile(path.join(projectRoot, "src", "main", "main.js"), "utf8"),
    readFile(path.join(projectRoot, "src", "main", "preload.js"), "utf8"),
    readFile(path.join(projectRoot, "src", "renderer", "app.js"), "utf8"),
  ]);

  assert.match(main, /COLLAPSED_SIZE = \{ width: 500, height: 90 \}/);
  assert.match(main, /return expanded \? EXPANDED_SIZE : COLLAPSED_SIZE/);
  assert.doesNotMatch(main, /contentWidth|set-content-width|MAX_CONTENT_WIDTH/);
  assert.doesNotMatch(preload, /fitContentWidth|set-content-width/);
  assert.doesNotMatch(renderer, /fitContentWidth|requestedContentWidth|MAX_CONTENT_WIDTH/);
  assert.match(renderer, /availableStatusWidth = Math\.max\(1, currentStatusWidth - 16\)/);
});

test("ships live model, EFFORT, and simple-instruction controls", async () => {
  const rendererRoot = path.resolve(__dirname, "..", "src", "renderer");
  const [html, renderer] = await Promise.all([
    readFile(path.join(rendererRoot, "index.html"), "utf8"),
    readFile(path.join(rendererRoot, "app.js"), "utf8"),
  ]);

  assert.match(html, /id="model-toggle"/);
  assert.match(html, /id="current-model"/);
  assert.match(html, /id="effort-value"/);
  assert.match(html, /id="instruction-form"/);
  assert.match(html, /<label class="eyebrow instruction-label" for="instruction-input">간단 지시<\/label>/);
  assert.match(renderer, /codexNotch\.getModels\(force\)/);
  assert.doesNotMatch(renderer, /MODEL_REFRESH_MS/);
  assert.doesNotMatch(renderer, /setInterval\(\(\) => void refreshModels/);
  assert.match(renderer, /if \(!models\.length\) \{\s*await refreshModels\(\)/);
  assert.match(renderer, /currentModelLabel\(displaySession\)/);
  assert.match(renderer, /return weeklyRatesForDisplay\(\)\[0\] \?\? null/);
  assert.match(renderer, /"주간 활동량"/);
  assert.match(renderer, /codexNotch\.sendInstruction\(/);
  assert.match(renderer, /instructionInput\.disabled = false/);
  assert.match(renderer, /instructionForm\.addEventListener\("click"[\s\S]*instructionInput\.focus/);
  assert.match(renderer, /elements\.instructionSend\.disabled =\s*unavailable \|\| Boolean\(modelLoadError\) \|\| busy/);
  assert.match(renderer, /진행 중이면 완료 후 같은 Codex 작업의 다음 턴으로 예약됩니다/);
  assert.match(renderer, /선택한 Codex 작업의 다음 턴으로 바로 전송됩니다/);
  assert.match(renderer, /\? "계속하기"/);
});

test("ships an artifact surface with safe open and reveal IPC", async () => {
  const projectRoot = path.resolve(__dirname, "..");
  const [html, renderer, preload, main] = await Promise.all([
    readFile(path.join(projectRoot, "src", "renderer", "index.html"), "utf8"),
    readFile(path.join(projectRoot, "src", "renderer", "app.js"), "utf8"),
    readFile(path.join(projectRoot, "src", "main", "preload.js"), "utf8"),
    readFile(path.join(projectRoot, "src", "main", "main.js"), "utf8"),
  ]);

  assert.match(html, /id="artifacts-card"[\s\S]*id="artifacts-count"[\s\S]*id="artifacts-status"[\s\S]*id="artifacts-list"/);
  assert.match(renderer, /function renderArtifacts\([\s\S]*classList\.toggle\("has-artifacts", hasArtifacts\)/);
  assert.match(renderer, /renderArtifacts\(subtaskOnlyView \? \[\] : snapshot\.artifacts, "artifact-history"\)/);
  assert.match(renderer, /codexNotch\.openArtifact\(artifact\.path\)/);
  assert.match(renderer, /codexNotch\.revealArtifact\(artifact\.path\)/);
  assert.match(preload, /"notch:open-artifact"/);
  assert.match(preload, /"notch:reveal-artifact"/);
  assert.match(main, /codexService\.artifact\(filePath\)[\s\S]*shell\.openPath\(artifact\.path\)/);
  assert.match(main, /codexService\.artifact\(filePath\)[\s\S]*shell\.showItemInFolder\(artifact\.path\)/);
});

test("groups compact read-only subtasks beneath their main task", async () => {
  const rendererRoot = path.resolve(__dirname, "..", "src", "renderer");
  const [html, renderer, styles] = await Promise.all([
    readFile(path.join(rendererRoot, "index.html"), "utf8"),
    readFile(path.join(rendererRoot, "app.js"), "utf8"),
    readFile(path.join(rendererRoot, "styles.css"), "utf8"),
  ]);

  assert.match(html, /<span class="eyebrow">작업 구조<\/span>[\s\S]*<h2>본작업<\/h2>/);
  assert.match(renderer, /function createSubtaskRow\([\s\S]*dataset\.detailControls = "false"/);
  assert.match(renderer, /function groupedSessions\([\s\S]*createSessionGroup\(group\.root, group\.children\)/);
  // The model/EFFORT picker talks to the Codex App Server, so it has no meaning
  // on the Claude notch and is hidden there rather than shown disabled.
  assert.match(renderer, /setHidden\(elements\.modelToggle, subtaskOnlyView \|\| isClaudeNotch\(\)\)/);
  assert.match(renderer, /setHidden\(elements\.activityGrid, subtaskOnlyView\)/);
  assert.match(renderer, /setHidden\(elements\.instructionForm, subtaskOnlyView\)/);
  assert.match(styles, /\.subtask-row\s*\{[\s\S]*height:\s*25px/);
  assert.match(styles, /\.subtask-summary\s*\{[\s\S]*text-overflow:\s*ellipsis/);
});

test("lets the user dismiss the notch and opt into login startup", async () => {
  const projectRoot = path.resolve(__dirname, "..");
  const [main, preload] = await Promise.all([
    readFile(path.join(projectRoot, "src", "main", "main.js"), "utf8"),
    readFile(path.join(projectRoot, "src", "main", "preload.js"), "utf8"),
  ]);

  assert.match(main, /new \w+\.Tray\(/);
  assert.match(main, /Menu\.buildFromTemplate\(/);
  assert.match(main, /label: "로그인 시 자동 시작"/);
  assert.match(main, /label: "종료"/);
  assert.match(main, /event\.preventDefault\(\);\s*setNotchHidden\(true\)/);
  assert.match(main, /window\.on\("hide",[\s\S]{0,80}userHidden/);
  assert.match(main, /PREFERENCES_FILE = "notch-preferences\.json"/);
  // An always-on notch that does not survive a reboot is not doing its job, so
  // autostart ships on — what has to be true is that it stays visible and
  // removable, which the tray toggle and a Startup shortcut both are.
  assert.match(main, /launchAtLogin: true/);
  assert.match(main, /if \(preferences\.launchAtLogin\)\s+configureLoginLaunch\(\);\s+else\s+clearLoginLaunch\(\);/);
  // Never overrule an existing registration on first run: doing that is what
  // left the notch dead after a reboot.
  assert.match(main, /preferences\.launchAtLogin = loginLaunchInstalled\(\) \|\| DEFAULT_PREFERENCES\.launchAtLogin/);
  assert.doesNotMatch(main, /else if \(!hadPreferences\)[\s\S]{0,200}?clearLoginLaunch\(\)/);
  // Quitting must never be a one-way door: the launcher is rewritten every start.
  assert.match(main, /ensureLauncherShortcuts\(\);/);
  // Only the installed copy owns the shortcuts; a checkout run must not
  // repoint them at a working tree that can move or go offline.
  assert.match(main, /function ensureLauncherShortcuts\(\)[\s\S]{0,400}?if \(!electron_1\.app\.isPackaged\)\s*return;/);
  // Folding is transient. Restoring it on launch brought the notch back as a
  // 14px sliver, which reads as "it did not start".
  assert.match(main, /folded: false,\s*expanded: false,\s*quietUntil:/);
  assert.match(main, /writeShortcut\(targets\.startMenu, false\)/);
  assert.match(main, /writeShortcut\(targets\.desktop, false\)/);
  assert.match(main, /writeShortcutLink\(/);
  // Autostart is a Startup-folder shortcut now; the legacy Run value is dropped
  // so the two mechanisms cannot disagree.
  assert.match(main, /writeShortcut\(targets\.startup, true\)/);
  assert.match(main, /"DELETE",[\s\S]{0,60}WINDOWS_RUN_KEY/);
  // Windows can push a topmost window under an ordinary one and leave both the
  // WS_EX_TOPMOST bit and Electron's flag reading true, so asking
  // `isAlwaysOnTop()` first is what let the notch sit buried for two days.
  assert.match(main, /window\.setAlwaysOnTop\(true, TOPMOST_LEVEL\);\s*reposition\(\)/);
  assert.doesNotMatch(main, /if \(!window\.isAlwaysOnTop\(\)\)/);
  // A deliberate gesture (shortcut relaunch, tray restore) bypasses the cooldown.
  // The periodic guard raises as well, through the cooldown — re-asserting the
  // level alone never climbs back over whatever took the top of the band.
  assert.match(main, /raiseWindow\(window, forceRaise\)/);
  assert.match(main, /function raiseWindow\(window, deliberate = false\)/);
  assert.match(main, /if \(!deliberate && now - lastMoveTopAt < MOVE_TOP_COOLDOWN_MS\)/);
  assert.match(main, /MOVE_TOP_COOLDOWN_MS = 60_000/);
  assert.match(main, /BOUNDS_TOLERANCE_PX = 2/);
  assert.match(main, /appliedShapeFolded === folded\)\s+return/);
  assert.match(main, /WINDOW_GUARD_INTERVAL_MS = 5_000/);
  assert.match(main, /RENDERER_RETRY_DELAYS_MS = \[250, 1_000, 4_000\]/);
  assert.match(main, /RENDERER_RETRY_LIMIT = 5/);
  assert.match(main, /powerMonitor\.on\("resume", \(\) => enforceWindowPresence\(\)\)/);
  assert.match(main, /"notch:view-state"/);
  assert.doesNotMatch(main, /disable-renderer-backgrounding/);
  assert.match(preload, /"notch:view-state"/);
});

test("lets the user mute notifications for a while from the tray", async () => {
  const projectRoot = path.resolve(__dirname, "..");
  const main = await readFile(path.join(projectRoot, "src", "main", "main.js"), "utf8");

  assert.match(main, /label: "알림 30분 끄기"/);
  assert.match(main, /label: "알림 2시간 끄기"/);
  assert.match(main, /label: "알림 켜기"/);
  // The menu has to say how much of the mute is left, or the only way to find
  // out is to wait for a notification that never comes.
  assert.match(main, /알림 꺼짐 · \$\{quietRemainingLabel\(quietRemaining\)\}/);
  assert.match(main, /QUIET_SHORT_MS = 30 \* 60_000/);
  assert.match(main, /QUIET_LONG_MS = 2 \* 60 \* 60_000/);
  assert.match(main, /quietUntil: storedQuietUntil\(stored\.quietUntil, Date\.now\(\)\)/);
  assert.match(main, /notifier\?\.setQuietUntil\(preferences\.quietUntil\)/);
  // Both agents reach the notifier; Claude used to be missing from it entirely.
  assert.match(main, /codexService\.on\("snapshot",[\s\S]{0,220}?notifier\?\.handle\(snapshot\)/);
  assert.match(main, /claudeService\.on\("snapshot",[\s\S]{0,220}?notifier\?\.handle\(snapshot\)/);
});

test("keeps real session names in main rows and fits the stats card", async () => {
  const rendererRoot = path.resolve(__dirname, "..", "src", "renderer");
  const [renderer, styles] = await Promise.all([
    readFile(path.join(rendererRoot, "app.js"), "utf8"),
    readFile(path.join(rendererRoot, "styles.css"), "utf8"),
  ]);

  assert.match(renderer, /title\.textContent = cleanDisplayText\(session\.title\) \|\| session\.cwdLabel/);
  assert.match(renderer, /const phaseLabel = children\.length[\s\S]*하위 작업:[\s\S]*phase\.textContent =/);
  assert.match(styles, /\.activity-grid\s*\{[\s\S]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(styles, /\.stats-card \.rate-item\s*\{[\s\S]*grid-template-columns:\s*auto minmax\(0, 1fr\)/);
});
