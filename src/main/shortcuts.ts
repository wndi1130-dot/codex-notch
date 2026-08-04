import path from "node:path";
import { AUTO_START_ARGUMENT, type CompanionRuntime } from "./companion";

// Launcher shortcuts, not registry values.
//
// The notch runs unpackaged from a path that contains spaces and Hangul, and a
// `Run` registry value has to carry that as one quoted command string. A `.lnk`
// stores the target, arguments and working directory as separate fields, so
// there is nothing to quote and nothing to mis-parse. It is also visible: the
// user can see it in the Start menu and delete it in Explorer, which a registry
// value never was.

export const SHORTCUT_NAME = "Codex Notch";
const SHORTCUT_FILE = `${SHORTCUT_NAME}.lnk`;

export interface ShortcutSpec {
  target: string;
  args: string;
  workingDirectory: string;
  description: string;
}

/**
 * Arguments are a single string for `shell.writeShortcutLink`. Each one is
 * quoted independently, which is what keeps a Hangul path with spaces intact.
 */
export function shortcutSpec(runtime: CompanionRuntime, autoStart: boolean): ShortcutSpec | null {
  if (runtime.platform !== "win32") return null;

  const parts = runtime.isPackaged ? [] : [runtime.appPath];
  if (autoStart) parts.push(AUTO_START_ARGUMENT);

  return {
    target: runtime.execPath,
    args: parts.map((part) => (part.startsWith("--") ? part : `"${part}"`)).join(" "),
    workingDirectory: runtime.isPackaged ? path.dirname(runtime.execPath) : runtime.appPath,
    description: "Codex와 Claude Code 상태를 보여주는 노치",
  };
}

export function startMenuShortcutPath(appData: string): string {
  return path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", SHORTCUT_FILE);
}

/** A shortcut here is what Windows actually runs at login. */
export function startupShortcutPath(appData: string): string {
  return path.join(
    appData,
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
    SHORTCUT_FILE,
  );
}

export function desktopShortcutPath(desktop: string): string {
  return path.join(desktop, SHORTCUT_FILE);
}
