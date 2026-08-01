import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_START_ARGUMENT,
  WITH_CODEX_ARGUMENT,
  loginLaunchSpec,
  shouldLaunchCodex,
  windowsLoginCommand,
  type CompanionRuntime,
} from "../src/main/companion";

function runtime(overrides: Partial<CompanionRuntime> = {}): CompanionRuntime {
  return {
    platform: "win32",
    isPackaged: false,
    execPath: "C:\\project\\electron.exe",
    appPath: "C:\\project\\codex-notch",
    argv: [],
    ...overrides,
  };
}

test("registers a stable Windows login launch for development and packaged builds", () => {
  assert.deepEqual(loginLaunchSpec(runtime()), {
    name: "Codex Notch",
    path: "C:\\project\\electron.exe",
    args: ["C:\\project\\codex-notch", AUTO_START_ARGUMENT],
  });
  assert.deepEqual(loginLaunchSpec(runtime({ isPackaged: true, execPath: "C:\\Apps\\CodexNotch.exe" })), {
    name: "Codex Notch",
    path: "C:\\Apps\\CodexNotch.exe",
    args: [AUTO_START_ARGUMENT],
  });
  assert.equal(loginLaunchSpec(runtime({ platform: "linux" })), null);
});

test("pairs direct launches with Codex but keeps login startup unobtrusive", () => {
  assert.equal(shouldLaunchCodex(runtime({ argv: [WITH_CODEX_ARGUMENT] })), true);
  assert.equal(shouldLaunchCodex(runtime({ isPackaged: true })), true);
  assert.equal(shouldLaunchCodex(runtime({ argv: [AUTO_START_ARGUMENT, WITH_CODEX_ARGUMENT] })), false);
  assert.equal(shouldLaunchCodex(runtime({ platform: "darwin", isPackaged: true })), false);
});

test("quotes the development login command without a shell", () => {
  const spec = loginLaunchSpec(runtime({
    execPath: "C:\\Program Files\\Electron\\electron.exe",
    appPath: "C:\\Users\\name\\Desktop Work\\codex-notch",
  }));
  assert.ok(spec);
  assert.equal(
    windowsLoginCommand(spec),
    '"C:\\Program Files\\Electron\\electron.exe" "C:\\Users\\name\\Desktop Work\\codex-notch" --codex-notch-autostart',
  );
});
