# 窗口唤醒 / 挪屏幕外 —— 原生窗口（Qt 等）静默抓图的定位助手。
#
# 为什么需要它：
#   Qt 的 grabToImage 要求窗口「可见」。hidden 与 QT_QPA_PLATFORM=offscreen
#   两条路都不成立（实测：不出图 / 报 "item's window is not visible"）。
#   唯一可行是照常可见启动，起窗瞬间 SetWindowPos 挪到屏幕外 —— Windows 认为
#   它 visible=False，Qt 仍认为窗口有效，grabToImage 照常出图。
#   （实测：挪屏外那张与屏幕内那张像素逐项一致，1619 vs 1623 色。）
#
# 用法：
#   # 启动一个进程，起窗即挪屏外，等它自己出图
#   powershell -File window.ps1 -Mode launch -Exe <path> -Args "--a --b" -X -20000
#   # 对一个已经在跑的 pid 挪窗口（不动前台）
#   powershell -File window.ps1 -Mode move -Pid 1234 -X -20000
#   # 挪回去
#   powershell -File window.ps1 -Mode move -Pid 1234 -X 100 -Y 100
#
# 输出最后一行是 JSON 摘要；过程日志走 stderr，不污染 JSON。
#
# SWP_NOSIZE(0x1) | SWP_NOZORDER(0x4) | SWP_NOACTIVATE(0x10) = 0x15
# 这三件事一个都不能省：NOSIZE 保住布局（Qt 依赖它算绘制），NOZORDER 不改层叠
# 顺序，NOACTIVATE 是关键 —— 少了它 SetWindowPos 本身就会去激活窗口抢前台。

param(
  [ValidateSet('launch', 'move', 'find')]
  [string]$Mode = 'move',
  [string]$Exe = '',
  [string]$Args = '',
  [string]$WorkDir = '',
  [int]$Pid = 0,
  [int]$X = -20000,
  [int]$Y = 0,
  [int]$MinWidth = 300,
  [int]$MinHeight = 300,
  [int]$WaitWindowMs = 25000,
  [int]$SettleMs = 3000,
  [switch]$NoKill
)

$ErrorActionPreference = 'Stop'

if (-not ([System.Management.Automation.PSTypeName]'W.Win').Type) {
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
namespace W {
  public class Win {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
    [DllImport("user32.dll")] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    public delegate bool EnumProc(IntPtr h, IntPtr p);
    public static List<IntPtr> ForPid(int want) {
      var list = new List<IntPtr>();
      EnumWindows(delegate(IntPtr h, IntPtr p) { int q; GetWindowThreadProcessId(h, out q); if (q == want) list.Add(h); return true; }, IntPtr.Zero);
      return list;
    }
    public static string Cls(IntPtr h) { var c = new StringBuilder(256); GetClassNameW(h, c, 256); return c.ToString(); }
    public static int[] Rect(IntPtr h) {
      RECT r; if (!GetWindowRect(h, out r)) return null;
      return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top };
    }
  }
}
'@
}

function Write-Log([string]$m) { [Console]::Error.WriteLine("  $m") }

function Fg-Pid {
  $p = 0
  [void][W.Win]::GetWindowThreadProcessId([W.Win]::GetForegroundWindow(), [ref]$p)
  return $p
}

function Pick-Window([int[]]$pids, [int]$minW, [int]$minH) {
  $best = [IntPtr]::Zero; $bestArea = 0; $bestMeta = $null
  foreach ($p in $pids) {
    foreach ($h in [W.Win]::ForPid($p)) {
      if (-not [W.Win]::IsWindow($h)) { continue }
      $r = [W.Win]::Rect($h)
      if (-not $r) { continue }
      if ($r[2] -lt $minW -or $r[3] -lt $minH) { continue }
      $area = $r[2] * $r[3]
      if ($area -gt $bestArea) {
        $bestArea = $area; $best = $h
        $bestMeta = [pscustomobject]@{
          hwnd = [long]$h; pid = $p; x = $r[0]; y = $r[1]; w = $r[2]; h = $r[3]
          visible = [W.Win]::IsWindowVisible($h); cls = [W.Win]::Cls($h)
        }
      }
    }
  }
  return [pscustomobject]@{ hwnd = $best; meta = $bestMeta }
}

$result = [ordered]@{ ok = $false; mode = $Mode; fgBefore = $null; fgAfter = $null; moved = $null; window = $null; stderr = ''; exitCode = $null }

switch ($Mode) {
  'find' {
    $pick = Pick-Window -pids @($Pid) -minW $MinWidth -minH $MinHeight
    $result.ok = ($pick.hwnd -ne [IntPtr]::Zero)
    $result.window = $pick.meta
  }
  'move' {
    $fgBefore = Fg-Pid
    $pick = Pick-Window -pids @($Pid) -minW $MinWidth -minH $MinHeight
    if ($pick.hwnd -eq [IntPtr]::Zero) { Write-Log "pid $Pid has no window >= ${MinWidth}x${MinHeight}"; break }
    $before = $pick.meta
    [void][W.Win]::SetWindowPos($pick.hwnd, [IntPtr]::Zero, $X, $Y, 0, 0, 0x15)
    Start-Sleep -Milliseconds 400
    $r = [W.Win]::Rect($pick.hwnd)
    $result.ok = $true
    $result.fgBefore = $fgBefore
    $result.fgAfter = Fg-Pid
    $result.moved = [pscustomobject]@{
      hwnd = [long]$pick.hwnd
      from = "$($before.x),$($before.y) $($before.w)x$($before.h)"
      to   = if ($r) { "$($r[0]),$($r[1]) $($r[2])x$($r[3])" } else { 'gone' }
      stillAlive = [W.Win]::IsWindow($pick.hwnd)
    }
    $result.window = $before
  }
  'launch' {
    if (-not (Test-Path $Exe)) { Write-Log "missing exe: $Exe"; break }
    $fgBefore = Fg-Pid
    $preexisting = @(Get-Process -Name ([System.IO.Path]::GetFileNameWithoutExtension($Exe)) -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)

    $spArgs = @{
      FilePath = $Exe
      PassThru = $true
      RedirectStandardError = $true
      RedirectStandardOutput = $true
      UseShellExecute = $false
    }
    if ($WorkDir) { $spArgs.WorkingDirectory = $WorkDir } else { $spArgs.WorkingDirectory = Split-Path -Parent $Exe }
    if ($Args.Trim()) { $spArgs.ArgumentList = ($Args -split '\s+' | Where-Object { $_ }) }

    $proc = Start-Process @spArgs
    Write-Log "started pid=$($proc.Id)"

    $sw = [Diagnostics.Stopwatch]::StartNew()
    $lastHwnd = [IntPtr]::Zero; $stable = 0; $pick = $null
    $ours = @($proc.Id)
    while ($sw.ElapsedMilliseconds -lt $WaitWindowMs) {
      $extra = @(Get-Process -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessName -eq [System.IO.Path]::GetFileNameWithoutExtension($Exe) -and $preexisting -notcontains $_.Id } |
        Select-Object -ExpandProperty Id)
      $pids = @($ours + $extra) | Select-Object -Unique
      $cand = Pick-Window -pids $pids -minW $MinWidth -minH $MinHeight
      if ($cand.hwnd -ne [IntPtr]::Zero -and $cand.hwnd -eq $lastHwnd -and [W.Win]::IsWindow($cand.hwnd)) { $stable++ } else { $stable = 0 }
      $lastHwnd = $cand.hwnd
      if ($stable -ge 3) { $pick = $cand; break }
      if ($proc.HasExited) { Write-Log "process exited early code=$($proc.ExitCode)"; break }
      Start-Sleep -Milliseconds 120
    }

    if (-not $pick) {
      $stderr = ''
      try { $stderr = $proc.StandardError.ReadToEnd() } catch {}
      $result.stderr = ($stderr -split "`n" | Select-Object -Last 12) -join "`n"
      $result.exitCode = if ($proc.HasExited) { $proc.ExitCode } else { $null }
      Write-Log "no stable window within ${WaitWindowMs}ms"
      try { if (-not $proc.HasExited) { $proc.Kill() } } catch {}
      break
    }

    Write-Log "window $($pick.meta.hwnd) $($pick.meta.w)x$($pick.meta.h)@$($pick.meta.x),$($pick.meta.y) in $($sw.ElapsedMilliseconds)ms"
    $before = $pick.meta
    [void][W.Win]::SetWindowPos($pick.hwnd, [IntPtr]::Zero, $X, $Y, 0, 0, 0x15)
    $movedAt = $sw.ElapsedMilliseconds

    # 挪完再等一会儿，让应用把「首帧」画出来（Qt 在 moved 之前那一帧常常是空的）
    Start-Sleep -Milliseconds $SettleMs

    $r = [W.Win]::Rect($pick.hwnd)
    $result.ok = $true
    $result.fgBefore = $fgBefore
    $result.fgAfter = Fg-Pid
    $result.window = $before
    $result.moved = [pscustomobject]@{
      hwnd = [long]$pick.hwnd
      from = "$($before.x),$($before.y) $($before.w)x$($before.h)"
      to   = if ($r) { "$($r[0]),$($r[1]) $($r[2])x$($r[3])" } else { 'gone' }
      atMs = $movedAt
      stillAlive = [W.Win]::IsWindow($pick.hwnd)
    }
    $result.pid = $proc.Id
    $result.childPids = @($pids)

    if (-not $NoKill) {
      try { $proc.WaitForExit(1000) | Out-Null } catch {}
      try { if (-not $proc.HasExited) { $proc.Kill() } } catch {}
      Get-Process -ErrorAction SilentlyContinue |
        Where-Object { $pids -contains $_.Id -and $_.Id -ne $PID } |
        ForEach-Object { try { $_.Kill() } catch {} }
      $result.exitCode = if ($proc.HasExited) { $proc.ExitCode } else { $null }
    }
  }
}

($result | ConvertTo-Json -Compress -Depth 6)
