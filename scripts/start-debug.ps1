[CmdletBinding()]
param(
  [int]$Port = 9223,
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
$arguments = @('"' + $escapedProjectRoot + '"', "--remote-debugging-port=$Port")
if ($AutoStart) {
  $arguments += "--codex-notch-autostart"
} elseif ($WithCodex) {
  $arguments += "--with-codex"
}

$shell = New-Object -ComObject Shell.Application
try {
  # Same detachment trick as start-detached.ps1: the already-running Explorer
  # shell creates the process, so the notch survives the terminal that launched
  # it. This variant adds the CDP port the smoke scripts attach to.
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

Write-Output "Codex Notch debug launch requested on port $Port."
