import { autoUpdater } from "electron-updater";

// Updates, without a dialog.
//
// The notch is a status strip the user is not looking at on purpose, so an
// update must never take the foreground. It downloads quietly, then waits: the
// new version is installed when the user quits anyway. Nothing here interrupts.

const FIRST_CHECK_DELAY_MS = 30_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1_000;

export interface UpdaterHandle {
  /** Set once a download has finished, so quit can hand over to the installer. */
  readonly pending: () => boolean;
  dispose(): void;
}

export function startUpdater(isPackaged: boolean, onStatus?: (message: string) => void): UpdaterHandle {
  // A checkout has no release to compare against, and electron-updater throws
  // rather than no-ops there.
  if (!isPackaged) {
    return { pending: () => false, dispose: () => undefined };
  }

  let downloaded = false;
  let timer: NodeJS.Timeout | null = null;

  autoUpdater.autoDownload = true;
  // Installing mid-session would close the window under the user. The installer
  // runs from the quit handler instead.
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;

  autoUpdater.on("update-downloaded", (info: { version?: string }) => {
    downloaded = true;
    onStatus?.(`새 버전 ${info.version ?? ""} 준비됨 · 종료하면 설치`.trim());
  });
  autoUpdater.on("error", (error: Error) => {
    // Offline, rate-limited, or no release yet — none of these are worth a toast.
    onStatus?.(`업데이트 확인 실패: ${error.message}`);
  });

  const check = (): void => {
    void autoUpdater.checkForUpdates().catch(() => undefined);
  };

  const first = setTimeout(check, FIRST_CHECK_DELAY_MS);
  timer = setInterval(check, CHECK_INTERVAL_MS);

  return {
    pending: () => downloaded,
    dispose: () => {
      clearTimeout(first);
      if (timer) clearInterval(timer);
      timer = null;
      autoUpdater.removeAllListeners();
    },
  };
}
