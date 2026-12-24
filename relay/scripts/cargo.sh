#!/usr/bin/env bash
# cargo with the tools this machine's GNU Rust needs for Tauri:
# WinLibs (MSVCRT) gives dlltool + as (import libraries) and windres (app icon/manifest).
# Usage: scripts/cargo.sh build -p relay --release
WL="$(ls -d "$HOME"/AppData/Local/Microsoft/WinGet/Packages/BrechtSanders.WinLibs.POSIX.MSVCRT*/mingw64/bin 2>/dev/null | head -1)"
if [ -z "$WL" ]; then
  echo "WinLibs not found: winget install --id BrechtSanders.WinLibs.POSIX.MSVCRT" >&2
  exit 1
fi
export PATH="$HOME/.cargo/bin:$WL:$PATH"
here="$(cd "$(dirname "$0")/.." && pwd)"
# cargo reads .cargo/config.toml from the current folder, not the manifest's: run from the project
# so the build always lands in the target-dir outside OneDrive (2026-10-25: a build from C:\ didn't).
cd "$here" || exit 1
exec cargo "$@" --manifest-path "$here/Cargo.toml"
