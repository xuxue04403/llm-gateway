# cap-window.ps1 —— 精确截取某个进程的主窗口
# 用法：pwsh -File cap-window.ps1 -Pid 1234 -Out D:\path\shot.png
param(
  # 注意：$PID 是 PowerShell 的只读自动变量，参数不能叫 -Pid（会报"无法覆盖变量 Pid"）
  [Parameter(Mandatory = $true)][int]$TargetPid,
  [Parameter(Mandatory = $true)][string]$Out
)
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class W {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
}
'@

$p = Get-Process -Id $TargetPid -ErrorAction Stop
$h = $p.MainWindowHandle
if ($h -eq [IntPtr]::Zero) { throw "进程 $TargetPid 没有主窗口句柄" }

[void][W]::ShowWindow($h, 9)   # SW_RESTORE
[void][W]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 600

$r = New-Object W+RECT
if (-not [W]::GetWindowRect($h, [ref]$r)) { throw 'GetWindowRect 失败' }
$w = $r.R - $r.L
$hgt = $r.B - $r.T
"rect: $($r.L),$($r.T) ${w}x${hgt}"

$bmp = New-Object System.Drawing.Bitmap $w, $hgt
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size)
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
"saved: $Out"

