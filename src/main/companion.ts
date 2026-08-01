export const AUTO_START_ARGUMENT = "--codex-notch-autostart";
export const WITH_CODEX_ARGUMENT = "--with-codex";
export const WINDOWS_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

export interface CompanionRuntime {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  execPath: string;
  appPath: string;
  argv: readonly string[];
}

export interface LoginLaunchSpec {
  name: string;
  path: string;
  args: string[];
}

export function loginLaunchSpec(runtime: CompanionRuntime): LoginLaunchSpec | null {
  if (runtime.platform !== "win32") return null;

  return {
    name: "Codex Notch",
    path: runtime.execPath,
    args: runtime.isPackaged
      ? [AUTO_START_ARGUMENT]
      : [runtime.appPath, AUTO_START_ARGUMENT],
  };
}

export function shouldLaunchCodex(runtime: CompanionRuntime): boolean {
  if (runtime.platform !== "win32") return false;
  if (runtime.argv.includes(AUTO_START_ARGUMENT)) return false;
  return runtime.isPackaged || runtime.argv.includes(WITH_CODEX_ARGUMENT);
}

function quoteWindowsCommandArgument(value: string): string {
  if (value.length > 0 && !/[\s"]/u.test(value)) return value;
  const escaped = value.replace(/(\\*)"/gu, "$1$1\\\"").replace(/(\\+)$/u, "$1$1");
  return `"${escaped}"`;
}

export function windowsLoginCommand(spec: LoginLaunchSpec): string {
  return [spec.path, ...spec.args].map(quoteWindowsCommandArgument).join(" ");
}
