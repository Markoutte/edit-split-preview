# Click a point inside the app window; coordinates are logical pixels relative
# to the window's top-left. Development helper for exercising the HTML chrome.
param(
    [int]$ProcessId = 0,
    [int]$X = 0,
    [int]$Y = 0,
    [int]$Dpi = 0,
    [int]$DX = 0,
    [int]$DY = 0,
    [int]$Steps = 12
)

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class WinClick {
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT rect);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }

    private delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);

    public static IntPtr FindMainWindow(uint target) {
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr h, IntPtr l) {
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            if (pid == target && IsWindowVisible(h) && GetWindow(h, 4) == IntPtr.Zero) {
                RECT r;
                if (GetWindowRect(h, out r) && (r.Right - r.Left) > 200) {
                    var title = new StringBuilder(512);
                    GetWindowTextW(h, title, 512);
                    if (title.Length > 0) { found = h; return false; }
                }
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }
}
"@

if ($ProcessId -le 0) {
    $ProcessId = (Get-Process -Name mdview -ErrorAction SilentlyContinue | Select-Object -First 1).Id
}
if ($ProcessId -le 0) { throw "No running mdview process found." }

[void][WinClick]::SetThreadDpiAwarenessContext([IntPtr](-4))
$hwnd = [WinClick]::FindMainWindow([uint32]$ProcessId)
if ($hwnd -eq [IntPtr]::Zero) { throw "No visible window for process $ProcessId." }

if ([WinClick]::IsIconic($hwnd)) { [void][WinClick]::ShowWindow($hwnd, 9) }
[void][WinClick]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0003) # TOPMOST, no move/size
[void][WinClick]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 400

$rect = New-Object WinClick+RECT
[void][WinClick]::GetWindowRect($hwnd, [ref]$rect)
$factor = [WinClick]::GetDpiForWindow($hwnd) / 96.0
if ($Dpi -gt 0) { $factor = $Dpi / 96.0 }
$px = [int]($rect.Left + $X * $factor)
$py = [int]($rect.Top + $Y * $factor)
[void][WinClick]::SetCursorPos($px, $py)
Start-Sleep -Milliseconds 120
[WinClick]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero) # LEFTDOWN
Start-Sleep -Milliseconds 80
if ($DX -ne 0 -or $DY -ne 0) {
    for ($i = 1; $i -le $Steps; $i++) {
        $mx = [int]($px + $DX * $factor * $i / $Steps)
        $my = [int]($py + $DY * $factor * $i / $Steps)
        [void][WinClick]::SetCursorPos($mx, $my)
        Start-Sleep -Milliseconds 35
    }
    Start-Sleep -Milliseconds 120
}
[WinClick]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero) # LEFTUP
[void][WinClick]::SetWindowPos($hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x0003) # NOTOPMOST
Write-Output "clicked $px,$py (logical $X,$Y at ${factor}x)"
