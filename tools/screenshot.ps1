# Capture an application window to a PNG with PrintWindow, so the capture works
# even when other windows cover it. Development helper for checking the GUI.
param(
    [string]$Out = "screenshot.png",
    [int]$ProcessId = 0
)

Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class WinCap {
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT rect);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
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
                if (GetWindowRect(h, out r) && (r.Right - r.Left) > 200 && (r.Bottom - r.Top) > 200) {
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

# The app is per-monitor DPI aware; this process must be too or Win32 returns
# virtualized window rectangles and PrintWindow crops the result.
[void][WinCap]::SetThreadDpiAwarenessContext([IntPtr](-4))

$hwnd = [WinCap]::FindMainWindow([uint32]$ProcessId)
if ($hwnd -eq [IntPtr]::Zero) { throw "No visible window for process $ProcessId." }

if ([WinCap]::IsIconic($hwnd)) { [void][WinCap]::ShowWindow($hwnd, 9) } # SW_RESTORE only if minimized
Start-Sleep -Milliseconds 800

$rect = New-Object WinCap+RECT
[void][WinCap]::GetWindowRect($hwnd, [ref]$rect)
$width = $rect.Right - $rect.Left
$height = $rect.Bottom - $rect.Top
if ($width -le 0 -or $height -le 0) { throw "Window has no size." }

$bitmap = New-Object System.Drawing.Bitmap $width, $height
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$hdc = $graphics.GetHdc()
# 2 = PW_RENDERFULLCONTENT, needed for DirectComposition content (WebView2).
$ok = [WinCap]::PrintWindow($hwnd, $hdc, 2)
$graphics.ReleaseHdc($hdc)
$path = Join-Path (Get-Location) $Out
$bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose()
$bitmap.Dispose()
Write-Output "$path (print=$ok ${width}x${height})"
