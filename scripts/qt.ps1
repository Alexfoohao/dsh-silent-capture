# Qt 路线运行器 —— 原生窗口（Qt 等）的静默抓图。
#
# 为什么这条路必须特殊处理：
#   Qt 的 grabToImage 要求窗口「真实可见」。两条更干净的路都不成立：
#     hidden                    → 不出图（item's window is not visible）
#     QT_QPA_PLATFORM=offscreen → 不出图（同上）
#   所以窗口只能真实建出来，然后想办法让它别挡用户。
#
# 让它别挡用户，默认走 layered（2026-12-10 起）：
#   窗口留在原地，加 WS_EX_LAYERED + WS_EX_TRANSPARENT，alpha 设 0。
#   对 DWM 它仍是可见窗口，grabToImage 照常出图；对用户它全透明且鼠标穿透。
#   这条路合「窗口只许出现在屏幕 1、不允许负数 x」的规则，因为压根没挪。
#
# 为什么不再用「挪到 -20000」：用户 2026-12-10 定下硬规，任何 Bot/工具唤起的
# 窗口只许出现在屏幕 1（物理像素 0≤x 且 x+宽≤3840），不许弹到副屏，
# 原「挪 -20000 离屏」做法不再合规。旧路径保留在 -HideMode move 里，
# 只为对比实验，默认绝不走。
#
# 两种做法的实测差别（同一 Qt 夹具，1350x930）：
#   layered  → 出图 61528 B，前台 pid 前后没变
#   move     → 出图 60937 B，但 stoleForeground=true（挪窗那一瞬抢了前台）
#   两图逐像素比：1255500 像素里 568 个不同（0.045%），差异全在夹具的实时时钟
#   和标题抗锯齿上，采样色彩集合 649/649 完全一致 —— 是同一画面。
#
# 为什么 PrintWindow 不用：Qt 用 D3D 渲染，PrintWindow 拿不到内容（实测 geom-fail），
# 而且窗口句柄在数百毫秒内就失效。通用原生抓图在这条路上不成立，
# 必须靠应用自己出图（本脚本因此要求 -GrabArgs 里的应用自带抓图参数）。
#
# 三件必须还回去的事：
#   1. 窗口外观/位置 —— 暴露样式与 alpha 按记录的原始值写回
#   2. 注册表主题 —— 带 --light/--dark 抓图会写 HKCU，跑完写回原值
#      （实测教训：一次 --light 抓图把用户原本的深色主题改成了浅色）
#   3. 前台 —— Qt 起窗那一瞬偶尔会抢一次前台（实测 22 次里 1 次），
#      一旦发现立刻用 ForceForeground 还回去；还原失败以 exit 3 退出，不许瞒。
#
# 用法：
#   powershell -File qt.ps1 -Exe <path> -GrabArgs "--grab-prefix P --grab-no-focus" ...
#   -HideMode layered 留在原地透明（默认）| move 挪到 -X -Y（已不合规，仅对比用）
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
  # 怎么让窗口不挡用户：
  #   layered = 留在原地改成全透明（默认，符合「窗口只许出现在屏幕 1」的新规则）
  #   move    = 挪到 X,Y（旧做法，靠 -X -20000 挪出屏幕，已不合规，留给对比实验）
  [ValidateSet('layered', 'move')][string]$HideMode = 'layered',
  [int]$X = 0,
  [int]$Y = 0,
  [int]$MinWidth = 200,
  [int]$MinHeight = 200,
  [int]$TimeoutMs = 60000,
  [int]$PollMs = 40,
  [switch]$NoRestoreMove,
  # 文字回读：默认关。目标窗口活着的那一刻用 UIA 读一次，抓完图窗口就没了。
  [switch]$WantText,
  [int]$TextLimit = 4000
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

    // Keep the window on screen but out of sight, instead of moving it to x=-20000.
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int idx);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int idx, int val);
    [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
    [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr h, out uint key, out byte alpha, out uint flags);

    public const int GWL_EXSTYLE = -20;
    public const int WS_EX_LAYERED = 0x00080000;
    public const int WS_EX_TRANSPARENT = 0x00000020;
    // NOACTIVATE tells Windows this window never takes the foreground. Without it
    // a window left on screen is handed focus at creation: measured 4 steals in 8 runs,
    // while the old move-off-screen path measured 0 in 8. Same lesson as Electron,
    // where setFocusable(false) was what actually stopped the foreground grab.
    public const int WS_EX_NOACTIVATE = 0x08000000;
    public const uint LWA_ALPHA = 0x00000002;

    public static int ExStyle(IntPtr h) { return GetWindowLong(h, GWL_EXSTYLE); }

    // Screen bounds must be read in physical pixels: both monitors here are at 150%,
    // so without DPI awareness GetSystemMetrics reports 2560x1440 while the real
    // addressable area is 3840x2160. The wrong scale misjudges a 3000px window as outside.
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int idx);

    // SPI_GETWORKAREA returns the WORK area, which excludes the taskbar.
    //
    // GetSystemMetrics(1) returns the FULL screen height (2160 here) while the user's
    // rule is judged against the work area (2088). The taskbar occupies the other 72px,
    // so a window tucked under it would be counted "on screen" even though nobody can
    // see it. Using the full height silently forgives exactly the case we must report.
    [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint action, uint param, ref RECT data, uint winIni);
    public const uint SPI_GETWORKAREA = 0x0030;

    // workFromSpi tells the caller whether the numbers really came from the work area
    // or fell back to the full screen, so a report never claims precision it lacks.
    public static bool workFromSpi = false;

    public static int[] PrimaryScreen() {
      try { SetProcessDPIAware(); } catch { }
      RECT wa = new RECT();
      bool ok = false;
      try { ok = SystemParametersInfo(SPI_GETWORKAREA, 0, ref wa, 0); } catch { ok = false; }
      if (ok && wa.Right > wa.Left && wa.Bottom > wa.Top) {
        workFromSpi = true;
        return new int[] { wa.Left, wa.Top, wa.Right - wa.Left, wa.Bottom - wa.Top };
      }
      workFromSpi = false;
      return new int[] { 0, 0, GetSystemMetrics(0), GetSystemMetrics(1) };
    }

    // Pull a window fully inside the given rect, keeping its size when it fits.
    //
    // Qt opens its QQuickView on the monitor under the mouse cursor. With the cursor on
    // the second screen the view is born at negative x (measured -1737,355 here), which
    // the user's rule forbids outright. Dimming it there would hide the violation
    // instead of fixing it, so the window is moved into the primary work area FIRST.
    //
    // SWP_ASYNCWINDOWPOS was in the first version and made this lie: it returns true
    // as soon as the request is QUEUED for another thread's message pump, so reading
    // the rect straight afterwards still showed the old position. Measured:
    // SetWindowPos said ok, GetWindowRect still reported -2605,533, and the report
    // claimed "pulled" while the window had not moved at all.
    // Now the move is synchronous (no ASYNC flag) and VERIFIED by reading back:
    // success means the window really is inside the rect, not that a request went out.
    public static bool PullInto(IntPtr h, int wx, int wy, int ww, int wh) {
      if (!IsWindow(h)) return false;
      RECT r;
      if (!GetWindowRect(h, out r)) return false;
      int cw = r.Right - r.Left;
      int ch = r.Bottom - r.Top;
      bool fits = (cw <= ww) && (ch <= wh);
      int nw = fits ? cw : Math.Max(1, ww);
      int nh = fits ? ch : Math.Max(1, wh);
      // SWP_NOACTIVATE(0x0010) | SWP_NOZORDER(0x0004) — synchronous on purpose.
      bool ok = SetWindowPos(h, IntPtr.Zero, wx, wy, nw, nh, 0x0010 | 0x0004);
      if (!ok) return false;
      RECT after;
      if (!GetWindowRect(h, out after)) return false;
      // Only inside AND non-empty counts as done; a vanished window is a failure too.
      bool inside = (after.Left >= wx) && ((after.Left + (after.Right - after.Left)) <= (wx + ww))
                 && (after.Top >= wy) && ((after.Top + (after.Bottom - after.Top)) <= (wy + wh));
      return inside;
    }

    // What a window looked like before it was made fully transparent.
    public struct HideState {
      public int exStyle;
      public bool hadLayered;
      public byte alpha;
      public bool hadAlpha;
    }

    // Make the window fully transparent and click-through.
    //
    // layered rather than moving it: as of 2026-12-10 windows may only appear on screen 1
    // and negative x is not allowed, so the old move-to-minus-20000 trick is out. Qt
    // grabToImage requires a visible window, so the only way left is staying put unseen.
    //
    // WS_EX_TRANSPARENT is not optional: an alpha=0 layered window is invisible but
    // still swallows mouse clicks, which would eat the user input.
    public static HideState Hide(IntPtr h) {
      HideState st = new HideState();
      st.exStyle = GetWindowLong(h, GWL_EXSTYLE);
      st.hadLayered = (st.exStyle & WS_EX_LAYERED) != 0;
      uint key; byte a; uint flags;
      st.hadAlpha = GetLayeredWindowAttributes(h, out key, out a, out flags);
      st.alpha = st.hadAlpha ? a : (byte)255;
      SetWindowLong(h, GWL_EXSTYLE, st.exStyle | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE);
      SetLayeredWindowAttributes(h, 0, 0, LWA_ALPHA);
      return st;
    }

    public static bool Unhide(IntPtr h, HideState st) {
      if (!IsWindow(h)) return false;
      SetWindowLong(h, GWL_EXSTYLE, st.exStyle);
      // Restore the original alpha when there was one, else put layered back to opaque.
      byte back = st.hadAlpha ? st.alpha : (byte)255;
      SetLayeredWindowAttributes(h, 0, back, LWA_ALPHA);
      return (GetWindowLong(h, GWL_EXSTYLE) == st.exStyle);
    }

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

# 窗口当前状态的快照：矩形 + 是否已透明。
# 定价于「处理那一瞬」，因为 Qt 的窗口往往在几百毫秒内自己就关掉了。
function Get-WindowSnapshot([IntPtr]$h) {
  $o = [pscustomobject]@{
    x = $null; y = $null; w = $null; h = $null
    alive = $false; dimmed = $false; alpha = 255
  }
  if (-not [W.Qt]::IsWindow($h)) { return $o }
  $o.alive = $true
  $r = New-Object W.Qt+RECT
  if ([W.Qt]::GetWindowRect($h, [ref]$r)) {
    $o.x = $r.Left; $o.y = $r.Top
    $o.w = $r.Right - $r.Left; $o.h = $r.Bottom - $r.Top
  }
  $ex = [W.Qt]::ExStyle($h)
  if (($ex -band 0x00080000) -ne 0) {
    $k = [uint32]0; $a = [byte]255; $fl = [uint32]0
    if ([W.Qt]::GetLayeredWindowAttributes($h, [ref]$k, [ref]$a, [ref]$fl)) {
      $o.alpha = $a
      $o.dimmed = ($a -eq 0)
    }
  }
  return $o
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

# 主屏工作区，在起进程之前取一次；后面「拉回主屏」和「是否在屏内」共用同一份数字。
#
# 用工作区（2088）而不是整屏（2160）：任务栏占掉那 72px 用户看不见，
# 窗口压在那儿应当算「不在可见工作区」；用整屏高会把它算成合规。
$screen = [W.Qt]::PrimaryScreen()
$workFromSpi = [W.Qt]::workFromSpi
$workX = $screen[0]; $workY = $screen[1]; $workW = $screen[2]; $workH = $screen[3]

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $Exe
$psi.WorkingDirectory = $WorkDir
$psi.Arguments = $GrabArgs
$psi.RedirectStandardError = $true
$psi.RedirectStandardOutput = $true
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true

$proc = [System.Diagnostics.Process]::Start($psi)

$hiddenList = @()
$stole = $false
$dimmedDone = $false
$firstImgAt = $null
$firstWinAt = $null
$restoredFg = $false
$samples = 0
$textRead = $false
$windowText = $null

while (-not $proc.HasExited -and $sw.ElapsedMilliseconds -lt $TimeoutMs) {
  $ours = @(Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessName -eq [System.IO.Path]::GetFileNameWithoutExtension($Exe) -and $before -notcontains $_.Id } |
    Select-Object -ExpandProperty Id)
  if ($ours.Count -eq 0) { $ours = @($proc.Id) }

  # 每一轮都检查：Qt 会在启动过程中陆续建出新窗口，只处理最早出现的那批不够。
  # 已经处理过的按 hwnd 记着，不重复处理。
  $found = Find-TargetWindows -pids $ours
  if ($null -eq $firstWinAt -and $found.Count -gt 0) { $firstWinAt = $sw.ElapsedMilliseconds }
  foreach ($f in $found) {
    if ($hiddenList | Where-Object { $_.hwnd -eq $f.hwnd }) { continue }
    $h = [IntPtr]$f.hwnd

    if ($HideMode -eq 'layered') {
      # 顺序很重要：先把窗口拉回主屏工作区，再设透明。
      #
      # Qt 默认按「鼠标所在那块屏」给 QQuickView 定位。光标在副屏时窗口就生在
      # 负数 x（本机实测 -1737,355），而用户硬规是窗口只许出现在屏幕 1。
      # 若只原地涂透明，那道违规还在，只是从「看得见」变成「看不见」——
      # 等于用透明把违规藏起来。所以先搬，再藏。
      $movedTo = $null
      $needMove = -not (($f.x -ge $workX) -and (($f.x + $f.w) -le ($workX + $workW)) -and
                        ($f.y -ge $workY) -and (($f.y + $f.h) -le ($workY + $workH)))
      if ($needMove) {
        if ([W.Qt]::PullInto($h, $workX, $workY, $workW, $workH)) {
          $r2 = New-Object W.Qt+RECT
          if ([W.Qt]::GetWindowRect($h, [ref]$r2)) {
            $movedTo = "$($r2.Left),$($r2.Top) $($r2.Right - $r2.Left)x$($r2.Bottom - $r2.Top)"
          } else { $movedTo = "$workX,$workY" }
        } else {
          [void]$notes.Add("pull-into-primary failed for hwnd $($f.hwnd)")
        }
      }
      # 这里先不涂透明。原因见下面的说明 —— 涂早了会把图弄淡。
      $snap = Get-WindowSnapshot -h $h
      $hiddenList += [pscustomobject]@{
        hwnd = $f.hwnd; cls = $f.cls; pid = $f.pid
        at = "$($f.x),$($f.y) $($f.w)x$($f.h)"
        movedTo = $movedTo
        snap = $snap
        state = $null
        dimmed = $false
      }
      
    } else {
      # 旧做法：挪出屏幕。用户 2026-12-10 定下不允许负数 x 后已不合规，
      # 只在显式 -HideMode move 时才走，留给对比实验用。
      [void][W.Qt]::SetWindowPos($h, [IntPtr]::Zero, $X, $Y, 0, 0, 0x15)
      $snap2 = Get-WindowSnapshot -h $h
      $hiddenList += [pscustomobject]@{
        hwnd = $f.hwnd; cls = $f.cls; pid = $f.pid
        at = "$($f.x),$($f.y) $($f.w)x$($f.h)"
        movedTo = $null
        snap = $snap2
        state = $null
      }
      
    }
  }

  # 见到新图立刻涂透明。
  #
  # 为什么不在窗口一出现就涂：Qt 的 grabToImage 按窗口合成的 alpha 渲染，
  # 窗口已经是 alpha=0 时抓出来的图会变淡。实测同一目标同一时刻：
  #   不涂透明直接跑 141 色 / 98,060 B
  #   先涂透明再抓     58 色 / 40,882 B   91% 像素相同但整体发灰
  # 所以顺序必须是「先让它抓，抓完再藏」。代价是窗口可见时间变长，
  # 这个代价记在 $result.exposureMs 里如实报，不含糊。
  if ($HideMode -eq 'layered' -and -not $dimmedDone -and $hiddenList.Count -gt 0) {
    $nowImgs = @(Get-ChildItem -Path $Out -Filter "*$GrabPattern" -File -ErrorAction SilentlyContinue |
      Where-Object { -not $baseline.ContainsKey($_.FullName) -or $_.LastWriteTimeUtc.Ticks -gt $baseline[$_.FullName] })
    if ($nowImgs.Count -gt 0) {
      $dimmedDone = $true
      $firstImgAt = $sw.ElapsedMilliseconds
      foreach ($m in $hiddenList) {
        $hh2 = [IntPtr]$m.hwnd
        # 窗口可能在写图之后立刻关闭。关掉了不等于没涂过 —— 记上，
        # 否则收尾统计会报「0 个已涂透明」，等于把做过的事洗掉。
        $m | Add-Member -NotePropertyName dimmed -NotePropertyValue $true -Force
        if (-not [W.Qt]::IsWindow($hh2)) { continue }
        try { $m.state = [W.Qt]::Hide($hh2) } catch { }
      }
    }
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

  # 文字回读：只在明确要求时做，且只在第一次找到窗口时读一次。
  #
  # 为什么必须在循环里做：目标程序（典型是 Qt）抓完图就自己退出，窗口随之消失，
  # 之后再想读就是「窗口不存在」。所以只能趁它活着、窗口刚建出来这一刻读。
  # 读的是 UI Automation 无障碍树，和屏幕阅读器看到的同一份，不碰前台。
  if ($WantText -and -not $textRead -and $found.Count -gt 0) {
    $textRead = $true
    $biggest = $found | Sort-Object { $_.w * $_.h } -Descending | Select-Object -First 1
    if ($biggest) {
      $textHwnd = [long]$biggest.hwnd
      $agentExe = Join-Path $PSScriptRoot '..\bin\silent-capture-agent.exe'
      $agentExe = [System.IO.Path]::GetFullPath($agentExe)
      if (Test-Path $agentExe) {
        try {
          $raw = & $agentExe text $textHwnd $TextLimit 2>$null
          $obj = $null
          try { $obj = ($raw | Out-String) | ConvertFrom-Json } catch {}
          if ($obj) {
            $windowText = [pscustomobject]@{
              hwnd = [long]$obj.hwnd
              pid = [int]$obj.pid
              chars = [int]$obj.chars
              elements = [int]$obj.elements
              text = [string]$obj.text
              error = if ($obj.error) { [string]$obj.error } else { '' }
            }
          } else {
            $windowText = [pscustomobject]@{ hwnd = $textHwnd; text = ''; error = 'agent returned unparsable text result' }
          }
        } catch {
          $windowText = [pscustomobject]@{ hwnd = $textHwnd; text = ''; error = "text read failed: $($_.Exception.Message)" }
        }
      } else {
        $windowText = [pscustomobject]@{ hwnd = $textHwnd; text = ''; error = "missing helper: $agentExe" }
      }
    }
  }

  $samples++
  Start-Sleep -Milliseconds $PollMs
}

$errText = ''
try { $errText = $proc.StandardError.ReadToEnd() } catch {}
try { $null = $proc.StandardOutput.ReadToEnd() } catch {}
$proc.WaitForExit(20000) | Out-Null

# 1) 窗口还原（每个处理过的都还）
if ($hiddenList.Count -gt 0 -and -not $NoRestoreMove) {
  $allBack = $true
  foreach ($m in $hiddenList) {
    $h = [IntPtr]$m.hwnd
    if (-not [W.Qt]::IsWindow($h)) { $allBack = $false; continue }
    if ($HideMode -eq 'layered') {
      if (-not [W.Qt]::Unhide($h, $m.state)) { $allBack = $false }
    } else {
      $parts = ($m.at -split ' ')
      $xy = ($parts[0] -split ',')
      [void][W.Qt]::SetWindowPos($h, [IntPtr]::Zero, [int]$xy[0], [int]$xy[1], 0, 0, 0x15)
    }
  }
  $result.restoredMove = $allBack
  if (-not $allBack) { [void]$notes.Add('some windows had already closed before they could be restored') }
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
if ($WantText) {
  $result.textRequested = $true
  $result.windowText = $windowText
}
if ($errText) { $result.stderr = ($errText -split "`n" | Select-Object -Last 8) -join "`n" }
if ($hiddenList.Count -gt 0) {
  $result.moved = @($hiddenList | ForEach-Object {
      $to = if ($HideMode -eq 'layered' -and $_.movedTo) { "pulled to $($_.movedTo) then layered alpha=0" }
            elseif ($HideMode -eq 'layered') { 'layered alpha=0 (already inside work area)' }
            else { "$X,$Y" }
      [pscustomobject]@{ hwnd = $_.hwnd; cls = $_.cls; pid = $_.pid; from = $_.at; to = $to }
    })
}
$result.hideMode = $HideMode

# 窗口可见时长 —— 这是「不打扰用户」与「图不能发灰」之间的真实代价，如实报出来。
#
# 旧做法（窗口一出现就涂透明）这个数是 0，但抓出来的图是灰的。
# 现在等目标写完图再涂，可见时长 = 写图时刻 - 首次见窗时刻。
# 写 0 就是撒谎，所以这里给真数；目标没出图时如实报 null。
if ($HideMode -eq 'layered') {
  if ($null -ne $firstWinAt -and $null -ne $firstImgAt) {
    $result.exposureMs = [int]($firstImgAt - $firstWinAt)
    $result.exposureNote = "窗口从首次出现到涂透明共可见 $($result.exposureMs)ms（等目标写完图才藏，否则图会发灰）"
  } elseif ($null -ne $firstWinAt) {
    $result.exposureMs = $null
    $result.exposureNote = '目标整轮没有写出 png，无法确定该在何时涂透明，窗口可见到进程退出为止'
  } else {
    $result.exposureMs = $null
    $result.exposureNote = '整轮没有见到我方窗口'
  }
}
$result.screen = [pscustomobject]@{
  x = $workX; y = $workY; w = $workW; h = $workH
  source = $(if ($workFromSpi) { 'SPI_GETWORKAREA' } else { 'GetSystemMetrics(full screen, fallback)' })
}

# 屏幕内新增窗口计数：这是用户的硬指标之一。
# 判据用物理像素 —— 这台机器 150% 缩放，用逻辑像素算会把大窗口误判成越界。
#
# 这里曾经有一个硬缺陷：老代码写 `if ($inside -and $visible -and -not $dimmed)`，
# 而 $dimmed 就是「本次 HideMode 是 layered」——默认值恰是 layered，
# 于是 -not $dimmed 恒为 false，$onScreen 永远 0。
# 结果窗口开在副屏（x 全负）也报「0 个屏幕内窗口」。
# 这和 evidence.js 里被修掉的「用『与我无关』把违规盖掉」是同一种错误：
# 一个恒假的豁免条件，把本该报出来的事实挡在门外。
#
# 现在拆成两个互不影响的结论：
#   inPrimary —— 矩形是否完整落在主屏工作区内（用户硬规的判据）
#   dimmed    —— 是否已涂成全透明（只说明「用户看不见」，不说明「合规」）
# 两条分开报。已透明但开在副屏仍然算违规：用户硬规是压根不该开在屏幕 2 之外。
$inPrimaryCount = 0
$inPrimaryList = @()
$outsidePrimaryCount = 0
$outsidePrimaryList = @()
$dimmedCount = 0
foreach ($m in $hiddenList) {
  $h = [IntPtr]$m.hwnd
  # 收尾时窗口多半已经自己关了。那时用处理瞬间留下的快照，而不是 continue 掉 ——
  # 直接 continue 会让计数变 0，正好把「窗口开在副屏」这件事洗干净。
  $live = Get-WindowSnapshot -h $h
  $use = if ($live.alive -and $null -ne $live.x) { $live }
         elseif ($m.snap -and $null -ne $m.snap.x) { $m.snap }
         else { $null }
  # 窗口关了，快照里没有「涂过没涂过」这件事（那一刻还没涂）。
  # 但 $m.dimmed 记着——补进去，否则「做过的事」会被统计洗成 0。
  if ($null -ne $use -and $m.dimmed) { $use | Add-Member -NotePropertyName dimmed -NotePropertyValue $true -Force }
  if ($null -eq $use) {
    [void]$notes.Add("window $($m.hwnd) had no readable rect at any point")
    continue
  }
  $wx = $use.x; $wy = $use.y; $ww = $use.w; $wh = $use.h
  $inPrimary = ($wx -ge $workX) -and (($wx + $ww) -le ($workX + $workW)) -and
               ($wy -ge $workY) -and (($wy + $wh) -le ($workY + $workH))
  $isDimmed = [bool]$use.dimmed
  $alphaNow = $use.alpha
  if ($isDimmed) { $dimmedCount++ }

  $item = [pscustomobject]@{
    hwnd = $m.hwnd; cls = $m.cls
    rect = "$wx,$wy ${ww}x${wh}"
    inPrimary = $inPrimary
    dimmed = $isDimmed
    alpha = $alphaNow
    observedAt = $(if ($live.alive -and $null -ne $live.x) { 'teardown' } else { 'at-hide' })
  }
  if ($inPrimary) { $inPrimaryCount++; $inPrimaryList += $item }
  else { $outsidePrimaryCount++; $outsidePrimaryList += $item }
}
$result.inPrimaryCount = $inPrimaryCount
$result.inPrimaryWindows = @($inPrimaryList)
$result.outsidePrimaryCount = $outsidePrimaryCount
$result.outsidePrimaryWindows = @($outsidePrimaryList)
$result.dimmedCount = $dimmedCount
# 旧字段名保留，但语义已修正：它就是「完整落在主屏工作区内的我方窗口数」。
$result.addedOnScreen = $inPrimaryCount
$result.addedOnScreenWindows = @($inPrimaryList | ForEach-Object {
    [pscustomobject]@{ hwnd = $_.hwnd; cls = $_.cls; rect = $_.rect }
  })

# 一句话结论：把「在不在屏幕 1」和「透没透明」都说清，不合并不混淆。
if ($hiddenList.Count -eq 0) {
  $result.verdict = '没有处理到任何目标窗口'
} elseif ($outsidePrimaryCount -gt 0) {
  $names = ($outsidePrimaryList | Select-Object -First 3 | ForEach-Object { "$($_.cls) $($_.rect)" }) -join ', '
  $dimTxt = if ($dimmedCount -gt 0) { "；其中 $dimmedCount 个已涂成全透明，但透明不等于合规——按用户硬规它压根不该出现在屏幕 1 之外" } else { '' }
  $result.verdict = "我方有 $outsidePrimaryCount 个窗口落在主屏工作区（$workX,$workY ${workW}x${workH}）之外：$names$dimTxt"
} else {
  $result.verdict = "我方 $inPrimaryCount 个窗口全部落在主屏工作区内（$workX,$workY ${workW}x${workH}），其中 $dimmedCount 个已涂成全透明"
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

# 我方进程 pid 必须交给调用方。
#
# 前台自检要判「这次抢前台的是不是我们自己起的」，判据是拿前台 pid 沿
# ParentProcessId 往上走、看能不能走到本次真正启动的目标进程。拿不到这个
# 锚点，调用方只能退回「以自己为锚点」，那就会把宿主里别的会话派生的进程
# 全算成我方——实测踩过：qt 抓图报「我方 electron(33676) 占了前台 1838ms」，
# 实际上那是另一个项目的常驻 electron，与本次抓图无关。
#
# $ours 是循环里算出来的同镜像名新进程，$proc.Id 是 Process.Start 亲手起的那个；
# 两个都要带出去，前者覆盖 Qt 自行重启子进程的情况，后者是兜底锚点。
$result.ourPids = @(
  @($ours) + @($proc.Id) |
    Where-Object { $_ -and [int]$_ -gt 0 } |
    Sort-Object -Unique
)
$result.targetPid = [int]$proc.Id

$result.ok = ($imgs.Count -gt 0)
$result.notes = @($notes)
if (-not $result.ok) { [void]$notes.Add("no png produced in $Out (exit=$($result.exitCode))"); $result.notes = @($notes) }

# 输出必须是 UTF-8，且必须在序列化之前设。
#
# PowerShell 5.1 默认按控制台代码页（本机 936/GBK）写 stdout。调用方是 Node 的
# execFile，它按 UTF-8 解码，于是路径里的中文被读成乱码（实测「项目」→「��Ŀ」），
# 拿乱码路径去 statSync 必然抛错，图明明在盘上却被判成「没出图」。
# 这个缺陷在控制台里手跑不会出现（编码链碰巧对上），只有被程序调用才暴露。
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)
($result | ConvertTo-Json -Compress -Depth 6)

# 抓图失败 → 2；前台抢了没还 → 3（就算出了图也照 3，不许瞒）
if (-not $result.ok) { exit 2 }
if ($stole -and -not $restoredFg) { exit 3 }
exit 0
