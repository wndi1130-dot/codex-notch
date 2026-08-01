[CmdletBinding()]
param(
  [switch]$WithCodex,
  [switch]$AutoStart
)

$ErrorActionPreference = "Stop"
$scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $scriptRoot "..")).Path
$electronPath = Join-Path $projectRoot "node_modules\electron\dist\electron.exe"

if (-not (Test-Path -LiteralPath $electronPath -PathType Leaf)) {
  throw "Codex Notch Electron executable was not found: $electronPath"
}

$escapedProjectRoot = $projectRoot.Replace('"', '\"')
$arguments = @('"' + $escapedProjectRoot + '"')
if ($AutoStart) {
  $arguments += "--codex-notch-autostart"
} elseif ($WithCodex) {
  $arguments += "--with-codex"
}

$shell = New-Object -ComObject Shell.Application
try {
  # Ask the already-running Explorer shell to create the process. This keeps
  # the notch outside the launching terminal/Codex process tree.
  $shell.ShellExecute(
    $electronPath,
    ($arguments -join " "),
    $projectRoot,
    "open",
    0
  )
} finally {
  [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)
}

Write-Output "Codex Notch detached launch requested."
