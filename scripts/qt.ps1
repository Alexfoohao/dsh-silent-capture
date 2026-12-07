# Qt 路线运行器 —— 原生窗口（Qt 等）的静默抓图。
#
# 为什么这条路必须特殊处理：
#   Qt 的 grabToImage 要求窗口「真实可见」。两条更干净的路都不成立：
#     hidden                    → 不出图（item's window is not visible）
#     QT_QPA_PLATFORM=offscreen → 不出图（同上）
#   唯一可行：照常可见启动，窗口一出现就用 SetWindowPos 挪到屏幕外。
#   Windows 认为它 visible=False，Qt 仍认为窗口有效，grabToImage 照常出图。
#   实测挪屏外那张与屏幕内那张像素逐项一致（1619 vs 1623 色），不是空白。
#
# 为什么 PrintWindow 不用：Qt 用 D3D 渲染，PrintWindow 拿不到内容（实测 geom-fail），
# 而且窗口句柄在数百毫秒内就失效。通用原生抓图在这条路上不成立，
# 必须靠应用自己出图（本脚本因此要求 -GrabArgs 里的应用自带抓图参数）。
#
# 三件必须还回去的事：
#   1. 窗口位置 —— 挪出屏幕只是手段，跑完挪回原处
#   2. 注册表主题 —— 带 --light/--dark 抓图会写 HKCU，跑完写回原值
#      （实测教训：一次 --light 抓图把用户原本的深色主题改成了浅色）
#   3. 前台 —— Qt 起窗那一瞬偶尔会抢一次前台（实测 22 次里 1 次），
#      一旦发现立刻用 ForceForeground 还回去；还原失败以 exit 3 退出，不许瞒。
#
# 用法：
#   powershell -File qt.ps1 -Exe <path> -GrabArgs "--grab-prefix P --grab-no-focus" ...
#   -X / -Y 挪到哪（默认 -20000,0）
#   -Out 出图目录；-Tag 文件名前缀
#   -GrabPattern "*.png" 应用出图的文件名模式
#   -RegistryKey "HKCU:\...\appearance" -RegistryValue dark  跑完还原这个值
#   -EnvPath ";" 分隔的额外 PATH 项（Qt DLL 目录）
#
# 输出最后一行 JSON；过程日志写 stderr。

param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [string]$GrabArgs = '',
  [string]$WorkDir = '',
  [string]$Out = '',
  [string]$Tag = 'grab',
  [string]$GrabPattern = '*.png',
  [string]$EnvPath = '',
  [string]$RegistryKey = '',
  [string]$RegistryValue = 'dark',
  [int]$X = -20000,
  [int]$Y = 0,
  [int]$MinWidth = 200,
  [int]$MinHeight = 200,
  [int]$TimeoutMs = 60000,
  [int]$PollMs = 40,
  [switch]$NoRestoreMove
)

$ErrorActionPreference = 'Stop'

if (-not ([System.Management.Automation.PSTypeName]'W.Qt').Type) {
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
namespace W {
  public class Qt {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(int a, int b, bool f);
    [DllImport("kernel32.dll")] public static extern int GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);

    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    public delegate bool EnumProc(IntPtr h, IntPtr p);

    public static List<IntPtr> ForPid(int want) {
      List<IntPtr> list = new List<IntPtr>();
      EnumWindows(delegate(IntPtr h, IntPtr p) {
        int q; GetWindowThreadProcessId(h, out q);
        if (q == want) list.Add(h);
        return true;
      }, IntPtr.Zero);
      return list;
    }

    public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassNameW(h, sb, 256); return sb.ToString(); }
    public static int PidOf(IntPtr h) { int p; GetWindowThreadProcessId(h, out p); return p; }

    // A plain SetForegroundWindow from a background process is refused by the
    // Windows foreground lock; attach to the current foreground thread first.
    public static bool ForceForeground(IntPtr target) {
      if (target == IntPtr.Zero || !IsWindow(target)) return false;
      if (GetForegroundWindow() == target) return true;
      IntPtr cur = GetForegroundWindow();
      int ignored = 0;
      int fgThread = cur == IntPtr.Zero ? 0 : GetWindowThreadProcessId(cur, out ignored);
      int myThread = GetCurrentThreadId();
      bool attached = false;
      if (fgThread != 0 && fgThread != myThread) attached = AttachThreadInput(myThread, fgThread, true);
      bool ok = SetForegroundWindow(target);
      if (!ok) { BringWindowToTop(target); ok = SetForegroundWindow(target); }
      if (attached) AttachThreadInput(myThread, fgThread, false);
      return GetForegroundWindow() == target;
    }
  }
}
'@
}

function Write-Log([string]$m) { [Console]::Error.WriteLine("  $m") }

# 找目标进程里所有面积够的窗口。
#
# 注意：不能只挪「最大的那一个」。实测 Qt 应用会同时有几个同尺寸的顶层窗口
# （Qt 的辅助顶层窗与主窗一样是 1920x1025），
# 只挪一个会挪错 —— 主窗还在屏幕里露着，出图虽然成功但确实盖住了用户。
# 所以把所有够大的顶层窗口全挪走，主窗必然在内。
function Find-TargetWindows([int[]]$pids) {
  $found = @()
  foreach ($p in $pids) {
    if ($p -le 0) { continue }
    foreach ($h in [W.Qt]::ForPid($p)) {
      if (-not [W.Qt]::IsWindow($h)) { continue }
      $r = New-Object W.Qt+RECT
      if (-not [W.Qt]::GetWindowRect($h, [ref]$r)) { continue }
      $w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
      if ($w -lt $MinWidth -or $hh -lt $MinHeight) { continue }
      $found += [pscustomobject]@{
        hwnd = [long]$h; pid = $p; x = $r.Left; y = $r.Top; w = $w; h = $hh
        area = $w * $hh; cls = [W.Qt]::Cls($h)
      }
    }
  }
  return $found
}

# 注册表读取必须容错：这个值可能是 DWORD、字符串 "true"/"false"，甚至 bool。
# 直接 [int] 强转会抛 InvalidCastFromStringToInteger —— 实测踩过。
function Read-FlagValue([string]$Key, [string]$Name) {
  if (-not $Key -or -not (Test-Path $Key)) { return $null }
  $item = Get-ItemProperty -Path $Key -ErrorAction SilentlyContinue
  if (-not $item) { return $null }
  $prop = $item.PSObject.Properties[$Name]
  if (-not $prop) { return $null }
  $v = $prop.Value
  if ($null -eq $v) { return $null }
  if ($v -is [bool]) { return @{ kind = 'bool'; value = $v } }
  if ($v -is [int] -or $v -is [long]) { return @{ kind = 'int'; value = [int]$v } }
  $s = ([string]$v).Trim().ToLower()
  if ($s -eq 'true' -or $s -eq '1') { return @{ kind = 'str'; value = $s } }
  if ($s -eq 'false' -or $s -eq '0') { return @{ kind = 'str'; value = $s } }
  return @{ kind = 'raw'; value = $v }
}

function Write-FlagValue([string]$Key, [string]$Name, $saved) {
  if (-not $saved) { return $false }
  try {
    switch ($saved.kind) {
      'int'  { Set-ItemProperty -Path $Key -Name $Name -Value ([int]$saved.value) -Type DWord }
      'bool' { Set-ItemProperty -Path $Key -Name $Name -Value ([int](if ($saved.value) { 1 } else { 0 })) -Type DWord }
      'str'  { Set-ItemProperty -Path $Key -Name $Name -Value ([string]$saved.value) -Type String }
      default { Set-ItemProperty -Path $Key -Name $Name -Value $saved.value }
    }
    return $true
  } catch { return $false }
}

$result = [ordered]@{
  ok = $false; tag = $Tag; moved = $null; restoredMove = $false
  fgBefore = $null; fgAfter = $null; stoleForeground = $false; restoredForeground = $false
  samples = 0; elapsedMs = 0; exitCode = $null
  images = @(); registry = $null; notes = @(); stderr = ''
}

$notes = New-Object System.Collections.ArrayList
$sw = [Diagnostics.Stopwatch]::StartNew()

# 记下跑之前的前台，用于还原
$fgHwnd0 = [W.Qt]::GetForegroundWindow()
$fgPid0 = [W.Qt]::PidOf($fgHwnd0)
$fgName0 = ''
try { $fgName0 = (Get-Process -Id $fgPid0 -ErrorAction SilentlyContinue).ProcessName } catch {}
$result.fgBefore = [pscustomobject]@{ hwnd = [long]$fgHwnd0; pid = $fgPid0; name = $fgName0 }

# 注册表原值（只在确实会改它的场合才有意义，但读了不亏）
$savedFlag = $null
if ($RegistryKey) {
  $savedFlag = Read-FlagValue $RegistryKey $RegistryValue
  $result.registry = [pscustomobject]@{
    key = $RegistryKey; name = $RegistryValue
    before = if ($savedFlag) { $savedFlag.value } else { $null }
    kind = if ($savedFlag) { $savedFlag.kind } else { $null }
    restored = $false
  }
}

# Qt DLL 进 PATH，否则 0xC0000135 缺 DLL 直接起不来
if ($EnvPath) {
  foreach ($p in ($EnvPath -split ';')) {
    $t = $p.Trim()
    if ($t -and (Test-Path $t) -and ($env:Path -notlike "*$t*")) { $env:Path = "$t;$env:Path" }
  }
}

if (-not $Out) { $Out = Join-Path ([System.IO.Path]::GetTempPath()) "sc-qt-$Tag" }
New-Item -ItemType Directory -Force -Path $Out | Out-Null
if (-not $WorkDir) { $WorkDir = Split-Path -Parent $Exe }

$before = @(Get-Process -ErrorAction SilentlyContinue |
  Where-Object { $_.ProcessName -eq [System.IO.Path]::GetFileNameWithoutExtension($Exe) } |
  Select-Object -ExpandProperty Id)

# 出图目录里可能本来就有别的 png（上一次抓的图、别的工具的图）。
# 必须在启动前记下基线，跑完只认「本轮的」——否则目标一个图都没出时，
# 这里会把目录里最旧的旧图当成结果交出去，等于凭空编造一次抓图。
$baseline = @{}
foreach ($f in (Get-ChildItem -Path $Out -Filter '*.png' -File -ErrorAction SilentlyContinue)) {
  $baseline[$f.FullName] = $f.LastWriteTimeUtc.Ticks
}

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $Exe
$psi.WorkingDirectory = $WorkDir
$psi.Arguments = $GrabArgs
$psi.RedirectStandardError = $true
$psi.RedirectStandardOutput = $true
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true

$proc = [System.Diagnostics.Process]::Start($psi)

$moved = $false
$movedList = @()
$stole = $false
$restoredFg = $false
$samples = 0

while (-not $proc.HasExited -and $sw.ElapsedMilliseconds -lt $TimeoutMs) {
  $ours = @(Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessName -eq [System.IO.Path]::GetFileNameWithoutExtension($Exe) -and $before -notcontains $_.Id } |
    Select-Object -ExpandProperty Id)
  if ($ours.Count -eq 0) { $ours = @($proc.Id) }

  # 每一轮都检查：Qt 会在启动过程中陆续建出新窗口，只挪最早出现的那批不够。
  # 已经挪过的按 hwnd 记着，不重复挪。
  $found = Find-TargetWindows -pids $ours
  foreach ($f in $found) {
    if ($movedList | Where-Object { $_.hwnd -eq $f.hwnd }) { continue }
    # SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE：只挪位置。
    # NOACTIVATE 少不得 —— 少了它 SetWindowPos 自己就会去激活窗口。
    [void][W.Qt]::SetWindowPos([IntPtr]$f.hwnd, [IntPtr]::Zero, $X, $Y, 0, 0, 0x15)
    $movedList += [pscustomobject]@{
      hwnd = $f.hwnd; cls = $f.cls; pid = $f.pid
      from = "$($f.x),$($f.y) $($f.w)x$($f.h)"
    }
    $moved = $true
  }

  # 兜底：起窗那一瞬偶尔自己抢前台。一旦我们的窗口变成前台，立刻还回去。
  $fgNow = [W.Qt]::GetForegroundWindow()
  $fgNowPid = [W.Qt]::PidOf($fgNow)
  if ($ours -contains $fgNowPid) {
    if (-not $stole) { $stole = $true }
    if (-not $restoredFg -and $fgHwnd0 -ne [IntPtr]::Zero) {
      if ([W.Qt]::ForceForeground($fgHwnd0)) { $restoredFg = $true }
    }
  }

  $samples++
  Start-Sleep -Milliseconds $PollMs
}

$errText = ''
try { $errText = $proc.StandardError.ReadToEnd() } catch {}
try { $null = $proc.StandardOutput.ReadToEnd() } catch {}
$proc.WaitForExit(20000) | Out-Null

# 1) 窗口位置还回去（每个挪过的都还）
if ($movedList.Count -gt 0 -and -not $NoRestoreMove) {
  $allBack = $true
  foreach ($m in $movedList) {
    if ([W.Qt]::IsWindow([IntPtr]$m.hwnd)) {
      $parts = ($m.from -split ' ')
      $xy = ($parts[0] -split ',')
      [void][W.Qt]::SetWindowPos([IntPtr]$m.hwnd, [IntPtr]::Zero, [int]$xy[0], [int]$xy[1], 0, 0, 0x15)
    } else {
      $allBack = $false
    }
  }
  $result.restoredMove = $allBack
  if (-not $allBack) { [void]$notes.Add('some windows had already closed before position restore') }
}

# 2) 注册表主题还回去（值真的变了才写）
if ($savedFlag -and $RegistryKey) {
  $now = Read-FlagValue $RegistryKey $RegistryValue
  $nowVal = if ($now) { $now.value } else { $null }
  if ($nowVal -ne $savedFlag.value) {
    $okWrite = Write-FlagValue $RegistryKey $RegistryValue $savedFlag
    $check = Read-FlagValue $RegistryKey $RegistryValue
    $checkVal = if ($check) { $check.value } else { $null }
    $result.registry.restored = ($okWrite -and $checkVal -eq $savedFlag.value)
    if (-not $result.registry.restored) { [void]$notes.Add('registry theme write-back failed') }
  } else {
    $result.registry.restored = $true
  }
}

$result.samples = $samples
$result.stoleForeground = $stole
$result.restoredForeground = $restoredFg
$result.elapsedMs = $sw.ElapsedMilliseconds
$result.exitCode = if ($proc.HasExited) { $proc.ExitCode } else { $null }
if ($errText) { $result.stderr = ($errText -split "`n" | Select-Object -Last 8) -join "`n" }
if ($movedList.Count -gt 0) {
  $result.moved = @($movedList | ForEach-Object {
      [pscustomobject]@{ hwnd = $_.hwnd; cls = $_.cls; pid = $_.pid; from = $_.from; to = "$X,$Y" }
    })
}

$fgHwnd1 = [W.Qt]::GetForegroundWindow()
$fgPid1 = [W.Qt]::PidOf($fgHwnd1)
$fgName1 = ''
try { $fgName1 = (Get-Process -Id $fgPid1 -ErrorAction SilentlyContinue).ProcessName } catch {}
$result.fgAfter = [pscustomobject]@{ hwnd = [long]$fgHwnd1; pid = $fgPid1; name = $fgName1 }

# 3) 收图 —— 只认本轮新产出或本轮被改写的文件。
#    判断依据：文件名不在基线里，或修改时间比基线新。
#    目标这次一个图都没出时，images 必须为空、ok=false、exit 2，
#    绝不能拿目录里的旧图顶替。
$imgs = @(Get-ChildItem -Path $Out -Filter "*$GrabPattern" -ErrorAction SilentlyContinue |
  Where-Object { $_.Extension -eq '.png' } |
  Where-Object {
    $k = $_.FullName
    if (-not $baseline.ContainsKey($k)) { $true }
    else { $_.LastWriteTimeUtc.Ticks -gt $baseline[$k] }
  } | Sort-Object LastWriteTime)
$result.images = @($imgs | ForEach-Object {
    [pscustomobject]@{ file = $_.FullName; bytes = $_.Length; name = $_.Name }
  })

$result.ok = ($imgs.Count -gt 0)
$result.notes = @($notes)
if (-not $result.ok) { [void]$notes.Add("no png produced in $Out (exit=$($result.exitCode))"); $result.notes = @($notes) }

($result | ConvertTo-Json -Compress -Depth 6)

# 抓图失败 → 2；前台抢了没还 → 3（就算出了图也照 3，不许瞒）
if (-not $result.ok) { exit 2 }
if ($stole -and -not $restoredFg) { exit 3 }
exit 0
