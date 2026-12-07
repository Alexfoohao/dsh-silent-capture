# 前台观测与还原 —— 静默抓取的「自证没打扰」探针。
#
# 为什么单独一个脚本：这件事只能用 Win32 API 做（GetForegroundWindow 只能从
# 本机窗口站读），而且要抓图前后各读一次。放成独立脚本，任何语言都能调，出问题
# 时也能单独跑一遍看原始输出。
#
# 用法：
#   powershell -File foreground.ps1 -Mode read
#       → {"hwnd":…,"pid":…,"name":…,"title":…,"chain":[pid,parent,…]}
#   powershell -File foreground.ps1 -Mode chain -TargetPid 1234
#       → {"chain":[…]}
#   powershell -File foreground.ps1 -Mode restore -Hwnd 111
#       → {"restored":true,"now":{…},"after":[…]}
#
# 两个实现上的硬要求（都是踩过的坑）：
#
#   1. 父进程链不能用 Get-CimInstance 逐层查。每层 WMI 大约 700ms，12 层要 8 秒；
#      抓图前后各读一次，光自检就把工具拖到没法用。这里改用 NtQueryInformationProcess
#      的 InheritedFromUniqueProcessId，一次系统调用一层，整个链 <10ms，也不依赖 WMI
#      服务（WMI 被停的机器上照样能跑）。
#
#   2. 还原前台必须 AttachThreadInput + SetForegroundWindow。后台进程直接
#      SetForegroundWindow 会被 Windows 前台锁静默拒绝 —— 目标应用 grab-offscreen
#      里已经踩过这个坑，照它的 ForceForeground 写法走。

param(
  [ValidateSet('read', 'chain', 'restore')]
  [string]$Mode = 'read',
  [int]$TargetPid = 0,
  [long]$Hwnd = 0,
  [int]$Depth = 12
)

$ErrorActionPreference = 'Stop'

if (-not ([System.Management.Automation.PSTypeName]'W.Fg2').Type) {
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
namespace W {
  public class Fg2 {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(int a, int b, bool f);
    [DllImport("kernel32.dll")] public static extern int GetCurrentThreadId();
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
    [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr proc, int cls, ref PROCESS_BASIC_INFORMATION info, int len, out int ret);

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_BASIC_INFORMATION {
      public IntPtr Reserved1;
      public IntPtr PebBaseAddress;
      public IntPtr Reserved2_0;
      public IntPtr Reserved2_1;
      public IntPtr UniqueProcessId;
      public IntPtr InheritedFromUniqueProcessId;
    }

    // 0x1000 = PROCESS_QUERY_LIMITED_INFORMATION，比 QUERY_INFORMATION 权限低，
    // 保护进程也大多能开；开不了就当作链到此为止，不抛错。
    //
    // 注意 C# 写法：PowerShell 5.1 内置的编译器只认 C# 5 语法。内联 out 变量
    // （out int x）、空传播（?.）这类 C# 6+ 的东西会直接编译失败，必须老实声明。
    public static int ParentOf(int pid) {
      IntPtr h = OpenProcess(0x1000, false, pid);
      if (h == IntPtr.Zero) { return 0; }
      try {
        PROCESS_BASIC_INFORMATION info = new PROCESS_BASIC_INFORMATION();
        int ret = 0;
        int st = NtQueryInformationProcess(h, 0, ref info, Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)), out ret);
        if (st != 0) { return 0; }
        return (int)info.InheritedFromUniqueProcessId;
      } finally { CloseHandle(h); }
    }

    public static int[] Chain(int start, int max) {
      var list = new List<int>();
      int id = start;
      for (int i = 0; i < max && id > 0; i++) {
        list.Add(id);
        int parent = ParentOf(id);
        if (parent == id) break;
        id = parent;
      }
      return list.ToArray();
    }

    public static string Title(IntPtr h) {
      var sb = new StringBuilder(512);
      GetWindowTextW(h, sb, 512);
      return sb.ToString();
    }

    public static int PidOf(IntPtr h) { int p; GetWindowThreadProcessId(h, out p); return p; }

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

function Get-ProcName([int]$p) {
  if ($p -le 0) { return '' }
  try { return (Get-Process -Id $p -ErrorAction Stop).ProcessName } catch { return '' }
}

function Read-Node([IntPtr]$h) {
  $p = [W.Fg2]::PidOf($h)
  [pscustomobject]@{
    hwnd  = [long]$h
    pid   = [int]$p
    name  = (Get-ProcName $p)
    title = [W.Fg2]::Title($h)
  }
}

switch ($Mode) {
  'read' {
    $h = [W.Fg2]::GetForegroundWindow()
    $n = Read-Node $h
    $chain = if ($n.pid -gt 0) { [W.Fg2]::Chain($n.pid, $Depth) } else { @() }
    [pscustomobject]@{
      platform = 'win32'
      hwnd     = $n.hwnd
      pid      = $n.pid
      name     = $n.name
      title    = $n.title
      chain    = @($chain)
    } | ConvertTo-Json -Compress
  }
  'chain' {
    [pscustomobject]@{ chain = @([W.Fg2]::Chain($TargetPid, $Depth)) } | ConvertTo-Json -Compress
  }
  'restore' {
    $ok = [W.Fg2]::ForceForeground([IntPtr]$Hwnd)
    $now = Read-Node ([W.Fg2]::GetForegroundWindow())
    $after = if ($now.pid -gt 0) { @([W.Fg2]::Chain($now.pid, $Depth)) } else { @() }
    [pscustomobject]@{
      restored  = [bool]$ok
      requested = [long]$Hwnd
      now       = $now
      after     = $after
    } | ConvertTo-Json -Compress
  }
}
