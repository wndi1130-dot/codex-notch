param(
  [int]$GuardWaitMilliseconds = 2200
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$electronPath = (Resolve-Path (Join-Path $projectRoot 'node_modules\electron\dist\electron.exe')).Path
$notchProcessIds = @(
  Get-Process -Name electron -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $electronPath } |
    Select-Object -ExpandProperty Id
)

if ($notchProcessIds.Count -eq 0) {
  throw 'No Codex Notch Electron process is running.'
}

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public sealed class CodexNotchWindowState {
  public long Hwnd { get; set; }
  public int ProcessId { get; set; }
  public bool Exists { get; set; }
  public bool Visible { get; set; }
  public bool Topmost { get; set; }
  public int Left { get; set; }
  public int Top { get; set; }
  public int Right { get; set; }
  public int Bottom { get; set; }
  public string Title { get; set; }
}

public static class CodexNotchWindowProbe {
  private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
  private const int GWL_EXSTYLE = -20;
  private const long WS_EX_TOPMOST = 0x00000008L;
  private const uint SWP_NOSIZE = 0x0001;
  private const uint SWP_NOMOVE = 0x0002;
  private const uint SWP_NOZORDER = 0x0004;
  private const uint SWP_NOACTIVATE = 0x0010;
  private const uint WM_CLOSE = 0x0010;
  private static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);

  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr(IntPtr hwnd, int index);
  [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  private struct Rect {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  public static CodexNotchWindowState[] Enumerate(int[] processIds) {
    HashSet<int> wanted = new HashSet<int>(processIds);
    List<CodexNotchWindowState> states = new List<CodexNotchWindowState>();
    EnumWindows(delegate(IntPtr hwnd, IntPtr lParam) {
      uint processId;
      GetWindowThreadProcessId(hwnd, out processId);
      if (!wanted.Contains((int)processId)) return true;
      states.Add(Inspect(hwnd.ToInt64()));
      return true;
    }, IntPtr.Zero);
    return states.ToArray();
  }

  public static CodexNotchWindowState Inspect(long hwndValue) {
    IntPtr hwnd = new IntPtr(hwndValue);
    bool exists = IsWindow(hwnd);
    uint processId = 0;
    if (exists) GetWindowThreadProcessId(hwnd, out processId);
    StringBuilder title = new StringBuilder(256);
    if (exists) GetWindowText(hwnd, title, title.Capacity);
    long style = exists ? GetWindowLongPtr(hwnd, GWL_EXSTYLE).ToInt64() : 0;
    Rect rect = new Rect();
    if (exists) GetWindowRect(hwnd, out rect);
    return new CodexNotchWindowState {
      Hwnd = hwndValue,
      ProcessId = (int)processId,
      Exists = exists,
      Visible = exists && IsWindowVisible(hwnd),
      Topmost = exists && (style & WS_EX_TOPMOST) != 0,
      Left = rect.Left,
      Top = rect.Top,
      Right = rect.Right,
      Bottom = rect.Bottom,
      Title = title.ToString()
    };
  }

  public static bool RemoveTopmost(long hwndValue) {
    return SetWindowPos(new IntPtr(hwndValue), HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
  }

  public static bool Move(long hwndValue, int x, int y) {
    return SetWindowPos(new IntPtr(hwndValue), IntPtr.Zero, x, y, 0, 0, SWP_NOZORDER | SWP_NOSIZE | SWP_NOACTIVATE);
  }

  public static bool Close(long hwndValue) {
    return PostMessage(new IntPtr(hwndValue), WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
  }
}
'@

$inventory = @([CodexNotchWindowProbe]::Enumerate($notchProcessIds))
$notchWindow = $inventory |
  Where-Object { $_.Title -eq 'Codex Notch' } |
  Select-Object -First 1

if (-not $notchWindow) {
  $inventory | Format-Table Hwnd, ProcessId, Exists, Visible, Topmost, Title -AutoSize
  throw 'The Codex Notch native window was not found on this desktop.'
}

$before = [CodexNotchWindowProbe]::Inspect($notchWindow.Hwnd)
$movePosted = [CodexNotchWindowProbe]::Move($notchWindow.Hwnd, $before.Left + 120, $before.Top + 80)
$afterMove = [CodexNotchWindowProbe]::Inspect($notchWindow.Hwnd)
Start-Sleep -Milliseconds $GuardWaitMilliseconds
$afterMoveGuard = [CodexNotchWindowProbe]::Inspect($notchWindow.Hwnd)
$removeTopmostPosted = [CodexNotchWindowProbe]::RemoveTopmost($notchWindow.Hwnd)
$afterRemoval = [CodexNotchWindowProbe]::Inspect($notchWindow.Hwnd)
Start-Sleep -Milliseconds $GuardWaitMilliseconds
$afterGuard = [CodexNotchWindowProbe]::Inspect($notchWindow.Hwnd)
$closePosted = [CodexNotchWindowProbe]::Close($notchWindow.Hwnd)
Start-Sleep -Milliseconds 600
$afterClose = [CodexNotchWindowProbe]::Inspect($notchWindow.Hwnd)

$passed =
  $before.Exists -and
  $before.Visible -and
  $before.Topmost -and
  $movePosted -and
  ($afterMove.Left -ne $before.Left) -and
  ($afterMove.Top -ne $before.Top) -and
  ($afterMoveGuard.Left -eq $before.Left) -and
  ($afterMoveGuard.Top -eq $before.Top) -and
  $removeTopmostPosted -and
  (-not $afterRemoval.Topmost) -and
  $afterGuard.Exists -and
  $afterGuard.Visible -and
  $afterGuard.Topmost -and
  $closePosted -and
  $afterClose.Exists -and
  $afterClose.Visible -and
  $afterClose.Topmost

[pscustomobject]@{
  passed = $passed
  hwnd = $notchWindow.Hwnd
  beforeVisible = $before.Visible
  beforeTopmost = $before.Topmost
  beforePosition = "$($before.Left),$($before.Top)"
  movedPosition = "$($afterMove.Left),$($afterMove.Top)"
  restoredPosition = "$($afterMoveGuard.Left),$($afterMoveGuard.Top)"
  afterRemovalTopmost = $afterRemoval.Topmost
  afterGuardVisible = $afterGuard.Visible
  afterGuardTopmost = $afterGuard.Topmost
  afterCloseExists = $afterClose.Exists
  afterCloseVisible = $afterClose.Visible
  afterCloseTopmost = $afterClose.Topmost
} | ConvertTo-Json

if (-not $passed) {
  exit 1
}
