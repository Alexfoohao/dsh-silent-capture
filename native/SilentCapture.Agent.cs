// SilentCapture.Agent - native helper for the DSH silent-capture plugin.
//
// Why a compiled helper instead of PowerShell:
//   Every foreground check needs GetForegroundWindow + the parent-process chain.
//   A cold `powershell -File ...` costs ~780 ms just to start, and the plugin has
//   to read the foreground both before and after every capture. That is 1.6 s of
//   pure overhead per screenshot, plus Add-Type compilation on top. This helper
//   answers the same questions in one process launch of a few milliseconds, and
//   it does not depend on WMI (whose service is disabled on some machines).
//
// Commands (last argument is `--json` to force machine-readable output):
//   fg                     read current foreground window + its process chain
//   chain <pid>            parent chain of a pid, up to 12 levels
//   restore <hwnd>         put a window back in the foreground (AttachThreadInput)
//   windows <pid>          list that pid's top-level windows with geometry
//   launch <json-spec>     start a process, move its window off-screen at first frame
//   move <pid> <x> <y>     move a running pid's biggest window to (x, y)
//   top                    snapshot of every visible top-level window (the diff baseline)
//   watch <ms> <maxMs>     stream that snapshot as JSON lines until maxMs or stdin closes
//
// Exit codes: 0 ok, 2 not found / nothing to do, 3 foreground could not be restored.
//
// Two practical findings this helper generalises, both field-tested before the plugin existed:
//   - the foreground ownership chain has to be walked via ParentProcessId, 12 levels up,
//     otherwise another application that changes the foreground looks like our own doing;
//   - SetWindowPos can move a visible window off-screen and put it back afterwards, which
//     is the only way to get a Qt widget to render a real frame while the user sees nothing.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// RECT lives inside Native; alias it so the command bodies stay readable.
using RECT = SilentCapture.Native.RECT;

namespace SilentCapture
{
    // partial: the desktop-window capture side lives in SilentCapture.Look.cs so this
    // file stays the foreground/probe helper it has always been.
    internal static partial class Native
    {
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(int a, int b, bool f);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr OpenDesktopW(string name, uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesk);
        [DllImport("user32.dll")] public static extern bool EnumDesktopWindows(IntPtr hDesk, EnumProc cb, IntPtr p);
        [DllImport("user32.dll")] public static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax,
            IntPtr hmodWinEventProc, WinEventProc lpfnWinEventProc, int idProcess, int idThread, uint dwFlags);
        [DllImport("user32.dll")] public static extern bool UnhookWinEvent(IntPtr hWinEventHook);
        [DllImport("user32.dll")] public static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd,
            uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);
        [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG lpMsg);
        [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG lpMsg);
        [DllImport("kernel32.dll")] public static extern int GetCurrentThreadId();
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(int access, bool inherit, int pid);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
        [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr proc, int cls, ref PROCESS_BASIC_INFORMATION info, int len, out int ret);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X, Y; }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_BASIC_INFORMATION
        {
            public IntPtr Reserved1;
            public IntPtr PebBaseAddress;
            public IntPtr Reserved2_0;
            public IntPtr Reserved2_1;
            public IntPtr UniqueProcessId;
            public IntPtr InheritedFromUniqueProcessId;
        }

        public delegate bool EnumProc(IntPtr h, IntPtr p);
        public delegate void WinEventProc(IntPtr hook, uint evt, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);
        [StructLayout(LayoutKind.Sequential)] public struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public int ptX;
            public int ptY;
        }

        // One row of the desktop snapshot used by the window-diff proof. A capture
        // run must not add a single visible top-level window; comparing these rows
        // before and after is what turns "we think we did not disturb you" into
        // something observable.
        public struct WinEntry
        {
            public IntPtr Hwnd;
            public int Pid;
            public string Class;
            public string Title;
            public int X, Y, W, H;
            public bool Visible;
            public bool Minimized;
        }

        // One display: full bounds plus the work area (taskbar excluded).
        // The work area is what decides whether the user could actually see a
        // window: a window fully below the work area is covered by the taskbar.
        //
        // Index here is the index in the EnumDisplayMonitors order, which is also
        // what MonitorFromWindow results are mapped back to.
        public struct MonitorEntry
        {
            public bool Primary;
            public int X, Y, W, H;
            public int WorkX, WorkY, WorkW, WorkH;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MONITORINFO
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
        }

        private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, IntPtr rect, IntPtr data);

        [DllImport("user32.dll")]
        private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr data);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO info);

        // The authoritative answer to "which display does this window belong to".
        // It is the same call the shell uses for taskbar / Alt-Tab grouping, so it
        // matches what the user perceives, and it needs no coordinate arithmetic
        // on our side - no hard-coded 3840, no assuming the secondary is on the left.
        //
        // MONITOR_DEFAULTTONEAREST (2) matters: for a window parked completely off
        // every display the system returns the NEAREST monitor instead of NULL, so
        // a window moved to -20000 still gets an answer we can judge.
        [DllImport("user32.dll")]
        private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);

        [DllImport("user32.dll")]
        private static extern IntPtr MonitorFromPoint(POINT pt, uint flags);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        // MONITORINFOF_PRIMARY
        private const uint MONITOR_PRIMARY = 0x00000001;
        private const uint MONITOR_DEFAULTTONEAREST = 2;
        // Enough to enumerate a desktop's windows; anything wider needs a permission the
        // agent has no reason to hold.
        private const uint DESKTOP_READOBJECTS = 0x0001;

        /// <summary>
        /// Ask the system which monitor owns a window. Returns null when the answer
        /// cannot be tied back to an entry from EnumDisplayMonitors.
        /// </summary>
        public static MonitorEntry? MonitorOfWindow(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return null;
            IntPtr hMon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            if (hMon == IntPtr.Zero) return null;
            MONITORINFO mi = new MONITORINFO();
            mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
            if (!GetMonitorInfoW(hMon, ref mi)) return null;
            MonitorEntry e = new MonitorEntry();
            e.Primary = (mi.dwFlags & MONITOR_PRIMARY) != 0;
            e.X = mi.rcMonitor.Left; e.Y = mi.rcMonitor.Top;
            e.W = mi.rcMonitor.Right - mi.rcMonitor.Left;
            e.H = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
            e.WorkX = mi.rcWork.Left; e.WorkY = mi.rcWork.Top;
            e.WorkW = mi.rcWork.Right - mi.rcWork.Left;
            e.WorkH = mi.rcWork.Bottom - mi.rcWork.Top;
            return e;
        }

        /// <summary>
        /// Same question, asked about a point instead of a window. Used only as a
        /// cross-check when a window handle answer looks surprising.
        /// </summary>
        public static MonitorEntry? MonitorOfPoint(int x, int y)
        {
            POINT pt = new POINT();
            pt.X = x; pt.Y = y;
            IntPtr hMon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
            if (hMon == IntPtr.Zero) return null;
            MONITORINFO mi = new MONITORINFO();
            mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
            if (!GetMonitorInfoW(hMon, ref mi)) return null;
            MonitorEntry e = new MonitorEntry();
            e.Primary = (mi.dwFlags & MONITOR_PRIMARY) != 0;
            e.X = mi.rcMonitor.Left; e.Y = mi.rcMonitor.Top;
            e.W = mi.rcMonitor.Right - mi.rcMonitor.Left;
            e.H = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
            e.WorkX = mi.rcWork.Left; e.WorkY = mi.rcWork.Top;
            e.WorkW = mi.rcWork.Right - mi.rcWork.Left;
            e.WorkH = mi.rcWork.Bottom - mi.rcWork.Top;
            return e;
        }

        /// <summary>
        /// Turn DPI awareness on, so every coordinate this helper returns (monitor
        /// geometry AND window rects) is in the same physical-pixel space.
        ///
        /// Without this a 150% display reports 2560 wide while GetWindowRect returns
        /// 3840-wide coordinates - two different rulers in one report. That is not a
        /// cosmetic mismatch: a window at x=2798 is legal on a 3840-wide screen and
        /// "out of bounds" on a 2560-wide one, so the same window flips verdict.
        ///
        /// Returns whether the process is DPI aware afterwards, so the caller can
        /// label the coordinate space instead of assuming it worked.
        /// </summary>
        public static bool EnsureDpiAware()
        {
            try
            {
                // Already aware (manifest or an earlier call) - do not fight it.
                if (IsProcessDpiAware()) return true;
            }
            catch { }
            try { return SetProcessDPIAware(); }
            catch { return false; }
        }

        [DllImport("user32.dll")]
        private static extern bool IsProcessDpiAware();

        /// <summary>
        /// Physical-pixel size of the virtual screen, straight from the display
        /// driver. DESKTOPHORZRES is identical whether or not the process is DPI
        /// aware, while HORZRES shrinks to the logical size on a scaled display.
        /// Used to prove the awareness call took effect.
        /// </summary>
        public static int[] PhysicalScreenSize()
        {
            try
            {
                IntPtr hdc = GetDC(IntPtr.Zero);
                if (hdc == IntPtr.Zero) return null;
                try
                {
                    int deskW = GetDeviceCaps(hdc, 118); // DESKTOPHORZRES
                    int deskH = GetDeviceCaps(hdc, 117); // DESKTOPVERTRES
                    int horz = GetDeviceCaps(hdc, 8);    // HORZRES
                    int vert = GetDeviceCaps(hdc, 10);   // VERTRES
                    int dpi = GetDeviceCaps(hdc, 88);    // LOGPIXELSX
                    return new int[] { deskW, deskH, horz, vert, dpi };
                }
                finally { ReleaseDC(IntPtr.Zero, hdc); }
            }
            catch { return null; }
        }

        [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
        [DllImport("gdi32.dll")] private static extern int GetDeviceCaps(IntPtr hdc, int index);

        /// <summary>Handle validity, without throwing on a closed window.</summary>
        public static bool IsWindowSafe(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return false;
            try { return IsWindow(hwnd); } catch { return false; }
        }

        /// <summary>Window rect in the same space as the monitor geometry.</summary>
        public static bool TryGetWindowRect(IntPtr hwnd, out RECT r)
        {
            r = new RECT();
            if (hwnd == IntPtr.Zero) return false;
            try { return GetWindowRect(hwnd, out r); } catch { return false; }
        }

        public static List<MonitorEntry> EnumMonitors()
        {
            List<MonitorEntry> list = new List<MonitorEntry>();
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr hMon, IntPtr hdc, IntPtr rect, IntPtr data)
            {
                MONITORINFO mi = new MONITORINFO();
                mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
                if (!GetMonitorInfoW(hMon, ref mi)) return true;
                MonitorEntry e = new MonitorEntry();
                e.Primary = (mi.dwFlags & MONITOR_PRIMARY) != 0;
                e.X = mi.rcMonitor.Left; e.Y = mi.rcMonitor.Top;
                e.W = mi.rcMonitor.Right - mi.rcMonitor.Left;
                e.H = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
                e.WorkX = mi.rcWork.Left; e.WorkY = mi.rcWork.Top;
                e.WorkW = mi.rcWork.Right - mi.rcWork.Left;
                e.WorkH = mi.rcWork.Bottom - mi.rcWork.Top;
                list.Add(e);
                return true;
            }, IntPtr.Zero);
            return list;
        }

        public static List<WinEntry> SnapshotVisible()
        {
            List<WinEntry> list = new List<WinEntry>();
            EnumWindows(delegate(IntPtr h, IntPtr p)
            {
                if (!IsWindow(h)) return true;
                if (!IsWindowVisible(h)) return true;
                RECT r = new RECT();
                if (!GetWindowRect(h, out r)) return true;
                WinEntry e = new WinEntry();
                e.Hwnd = h;
                e.Pid = PidOf(h);
                e.Class = ClassOf(h);
                e.Title = TitleOf(h);
                e.X = r.Left; e.Y = r.Top;
                e.W = r.Right - r.Left; e.H = r.Bottom - r.Top;
                e.Visible = true;
                e.Minimized = IsIconic(h);
                list.Add(e);
                return true;
            }, IntPtr.Zero);
            return list;
        }

        /// <summary>
        /// Visible top-level windows of a named desktop.
        ///
        /// EnumWindows only walks the calling thread's own desktop, so a target started on
        /// a private desktop is invisible to it - which is exactly right for the "did
        /// anything appear on the user's screen" check, and exactly wrong for "find the
        /// window I just launched". This is the other half: open the desktop by name and
        /// walk it with EnumDesktopWindows.
        ///
        /// Returns null when the desktop cannot be opened, so callers can tell "no windows"
        /// apart from "I could not look".
        /// </summary>
        public static List<WinEntry> SnapshotDesktop(string desktopName)
        {
            if (string.IsNullOrEmpty(desktopName)) return null;
            IntPtr hDesk = OpenDesktopW(desktopName, 0, false, DESKTOP_READOBJECTS);
            if (hDesk == IntPtr.Zero) return null;
            try
            {
                List<WinEntry> list = new List<WinEntry>();
                EnumDesktopWindows(hDesk, delegate(IntPtr h, IntPtr p)
                {
                    if (!IsWindow(h)) return true;
                    if (!IsWindowVisible(h)) return true;
                    RECT r = new RECT();
                    if (!GetWindowRect(h, out r)) return true;
                    WinEntry e = new WinEntry();
                    e.Hwnd = h;
                    e.Pid = PidOf(h);
                    e.Class = ClassOf(h);
                    e.Title = TitleOf(h);
                    e.X = r.Left; e.Y = r.Top;
                    e.W = r.Right - r.Left; e.H = r.Bottom - r.Top;
                    e.Visible = true;
                    e.Minimized = IsIconic(h);
                    list.Add(e);
                    return true;
                }, IntPtr.Zero);
                return list;
            }
            finally { CloseDesktop(hDesk); }
        }

        public static string SnapshotJson(List<WinEntry> list)
        {
            // ProcPath costs a process-open each; dedupe by pid so a window set of 30 rows
            // typically resolves only a handful of distinct processes.
            Dictionary<int, string[]> procCache = new Dictionary<int, string[]>();
            StringBuilder sb = new StringBuilder();
            sb.Append('[');
            for (int i = 0; i < list.Count; i++)
            {
                WinEntry e = list[i];
                if (i > 0) sb.Append(',');
                string[] info;
                if (!procCache.TryGetValue(e.Pid, out info))
                {
                    info = new string[] { ProcName(e.Pid), ProcPath(e.Pid) };
                    procCache[e.Pid] = info;
                }
                Json w = new Json();
                w.Int("hwnd", (long)e.Hwnd)
                 .Int("pid", e.Pid)
                 .Str("class", e.Class)
                 .Str("title", e.Title)
                 .Str("proc", info[0])
                 .Str("path", info[1])
                 .Int("x", e.X).Int("y", e.Y)
                 .Int("width", e.W).Int("height", e.H)
                 .Bool("minimized", e.Minimized);
                sb.Append(w.ToString());
            }
            sb.Append(']');
            return sb.ToString();
        }

        public static List<IntPtr> WindowsOf(int pid)
        {
            List<IntPtr> list = new List<IntPtr>();
            EnumWindows(delegate(IntPtr h, IntPtr p)
            {
                int q;
                GetWindowThreadProcessId(h, out q);
                if (q == pid) list.Add(h);
                return true;
            }, IntPtr.Zero);
            return list;
        }

        public static int PidOf(IntPtr h)
        {
            int p;
            GetWindowThreadProcessId(h, out p);
            return p;
        }

        public static string TitleOf(IntPtr h)
        {
            StringBuilder sb = new StringBuilder(512);
            GetWindowTextW(h, sb, 512);
            return sb.ToString();
        }

        public static string ClassOf(IntPtr h)
        {
            StringBuilder sb = new StringBuilder(256);
            GetClassNameW(h, sb, 256);
            return sb.ToString();
        }

        // PROCESS_QUERY_LIMITED_INFORMATION (0x1000) opens most processes including
        // several protected ones; when it fails we report 0 and stop the chain
        // instead of throwing.
        public static int ParentOf(int pid)
        {
            IntPtr h = OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return 0;
            try
            {
                PROCESS_BASIC_INFORMATION info = new PROCESS_BASIC_INFORMATION();
                int ret = 0;
                int st = NtQueryInformationProcess(h, 0, ref info, Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)), out ret);
                if (st != 0) return 0;
                return (int)info.InheritedFromUniqueProcessId;
            }
            finally { CloseHandle(h); }
        }

        public static int[] Chain(int start, int max)
        {
            List<int> list = new List<int>();
            int id = start;
            for (int i = 0; i < max && id > 0; i++)
            {
                list.Add(id);
                int parent = ParentOf(id);
                if (parent == id) break;
                id = parent;
            }
            return list.ToArray();
        }

        // A plain SetForegroundWindow from a background process is silently refused
        // by the Windows foreground lock. AttachThreadInput to the current foreground
        // thread first, then the call is honoured - the same trick grab-offscreen.ps1
        // uses and the reason it exists at all.
        public static bool ForceForeground(IntPtr target)
        {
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

        // SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE.
        // NOSIZE keeps the layout (Qt computes its painting from it), NOZORDER keeps
        // the stacking order unchanged, and NOACTIVATE is the load-bearing one: without
        // it SetWindowPos itself activates the window and steals the foreground.
        public const uint SwpNoActivate = 0x0001 | 0x0004 | 0x0010;

        public static string ProcName(int pid)
        {
            if (pid <= 0) return "";
            try { return Process.GetProcessById(pid).ProcessName; } catch { return ""; }
        }

        // Full exe path — the target picker needs it: the route (electron / qt / native)
        // is decided from what kind of executable owns the window, and a bare process
        // name is not enough (electron.exe could be any of a dozen apps).
        // MainModule throws Win32Exception for elevated or protected processes, so fall
        // back to QueryFullProcessImageName with the minimum rights that still answer.
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder buf, ref int size);

        public static string ProcPath(int pid)
        {
            if (pid <= 0) return "";
            try
            {
                Process p = Process.GetProcessById(pid);
                string f = p.MainModule.FileName;
                if (!string.IsNullOrEmpty(f)) return f;
            }
            catch { /* fall through to the API path */ }

            // PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            IntPtr h = OpenProcess(0x1000, false, pid);
            if (h == IntPtr.Zero) return "";
            try
            {
                int size = 1024;
                StringBuilder sb = new StringBuilder(size);
                if (QueryFullProcessImageName(h, 0, sb, ref size)) return sb.ToString();
                return "";
            }
            catch { return ""; }
            finally { CloseHandle(h); }
        }

        public static string RectText(RECT r)
        {
            return (r.Right - r.Left) + "x" + (r.Bottom - r.Top) + "@" + r.Left + "," + r.Top;
        }

        // ---- UI Automation text read ----------------------------------------
        //
        // Why UIA rather than GetWindowText: GetWindowText returns only the caption a
        // window set for itself. Real content lives in child controls or, for Chromium
        // and Qt, in pixels with no message-answering child at all. UIA walks the same
        // accessibility tree a screen reader uses, so it sees what the user sees.
        //
        // Uses the managed UIAutomationClient assembly that ships with .NET Framework
        // (measured present at Framework64\v4.0.30319\WPF). Hand-rolling the COM vtable
        // would risk an AccessViolation the moment a slot is off by one.
        //
        // Every failure returns a reason instead of throwing: a window that refuses UIA
        // must degrade to "no text", never fail the capture around it.

        public sealed class TextResult
        {
            public string Text = "";
            public int Elements;
            public string Error = "";
        }

        public static TextResult ReadText(IntPtr hwnd, int maxChars)
        {
            TextResult r = new TextResult();
            try
            {
                System.Windows.Automation.AutomationElement root =
                    System.Windows.Automation.AutomationElement.FromHandle(hwnd);
                if (root == null) { r.Error = "FromHandle returned null"; return r; }

                // TextPattern on the root first: some apps (rich editors, document views)
                // expose the whole body through it, which is far cheaper than walking.
                try
                {
                    object tp = root.GetCurrentPattern(System.Windows.Automation.TextPattern.Pattern);
                    System.Windows.Automation.TextPattern pat = tp as System.Windows.Automation.TextPattern;
                    if (pat != null)
                    {
                        string all = pat.DocumentRange.GetText(maxChars);
                        if (!string.IsNullOrEmpty(all))
                        {
                            r.Text = Squash(all, maxChars);
                            r.Elements = 1;
                            return r;
                        }
                    }
                }
                catch { /* pattern not supported; fall through to the walk */ }

                // Walk: Name + Value of every descendant, which covers buttons, labels,
                // list items, table cells and text boxes without a special case each.
                System.Windows.Automation.Condition any =
                    System.Windows.Automation.Condition.TrueCondition;
                System.Windows.Automation.AutomationElementCollection kids =
                    root.FindAll(System.Windows.Automation.TreeScope.Descendants, any);

                StringBuilder sb = new StringBuilder();
                int n = 0;
                int count = 0;
                for (int i = 0; i < kids.Count; i++)
                {
                    if (sb.Length >= maxChars) break;
                    System.Windows.Automation.AutomationElement el = kids[i];
                    count++;
                    string piece = "";
                    try { piece = el.Current.Name; } catch { /* element raced away */ }
                    if (string.IsNullOrEmpty(piece))
                    {
                        try
                        {
                            object vp = el.GetCurrentPattern(System.Windows.Automation.ValuePattern.Pattern);
                            System.Windows.Automation.ValuePattern v =
                                vp as System.Windows.Automation.ValuePattern;
                            if (v != null) piece = v.Current.Value;
                        }
                        catch { /* no value pattern */ }
                    }
                    if (string.IsNullOrEmpty(piece)) continue;
                    piece = piece.Trim();
                    if (piece.Length == 0) continue;
                    // Dedupe consecutive repeats: many list rows repeat their group label.
                    if (sb.Length > 0 && sb.ToString().EndsWith(piece)) continue;
                    sb.Append(piece).Append('\n');
                    n++;
                }
                r.Text = Squash(sb.ToString(), maxChars);
                r.Elements = count;
                // 区分两种「空」，不能糊成一句：
                //   - 树里有元素但都没名字：界面是用绘制出来的（Qt/QML 的 Text 就是），
                //     UIA 拿不到正文，这是目标侧的限制，不是读失败。
                //   - 树本身就是空的：窗口还没建好，或这扇窗根本没接无障碍。
                if (n == 0)
                {
                    r.Error = count > 0
                        ? "the window exposes " + count + " elements but none carry text "
                          + "(typically Qt/QML drawn text, which does not enter the accessibility tree)"
                        : "the accessibility tree is empty (window not ready, or it exposes nothing)";
                }
                return r;
            }
            catch (Exception e)
            {
                r.Error = e.GetType().Name + ": " + e.Message;
                return r;
            }
        }

        // Collapse runs of whitespace so the text survives being put in one JSON field.
        private static string Squash(string s, int maxChars)
        {
            if (string.IsNullOrEmpty(s)) return "";
            StringBuilder sb = new StringBuilder(s.Length);
            bool space = false;
            foreach (char c in s)
            {
                if (c == '\r') continue;
                if (c == '\n')
                {
                    if (sb.Length > 0 && sb[sb.Length - 1] != '\n') sb.Append('\n');
                    space = false;
                    continue;
                }
                if (char.IsWhiteSpace(c))
                {
                    if (!space && sb.Length > 0 && sb[sb.Length - 1] != '\n') { sb.Append(' '); space = true; }
                    continue;
                }
                sb.Append(c);
                space = false;
                if (sb.Length >= maxChars) break;
            }
            return sb.ToString().Trim();
        }
    }

    // Minimal JSON writer: the helper must not depend on any serialiser assembly
    // being present in whatever runtime folder it is launched from.
    internal sealed class Json
    {
        private readonly StringBuilder sb = new StringBuilder();
        private bool needComma;

        public Json() { sb.Append('{'); }

        private void Key(string k)
        {
            if (needComma) sb.Append(',');
            needComma = true;
            sb.Append('"').Append(Escape(k)).Append("\":");
        }

        public Json Raw(string k, string json)
        {
            Key(k);
            sb.Append(json);
            return this;
        }

        public Json Str(string k, string v)
        {
            Key(k);
            if (v == null) sb.Append("null");
            else sb.Append('"').Append(Escape(v)).Append('"');
            return this;
        }

        public Json Num(string k, double v)
        {
            Key(k);
            sb.Append(v.ToString("0.####", CultureInfo.InvariantCulture));
            return this;
        }

        public Json Int(string k, long v)
        {
            Key(k);
            sb.Append(v.ToString(CultureInfo.InvariantCulture));
            return this;
        }

        public Json Bool(string k, bool v)
        {
            Key(k);
            sb.Append(v ? "true" : "false");
            return this;
        }

        public Json IntArray(string k, int[] values)
        {
            Key(k);
            sb.Append('[');
            for (int i = 0; i < values.Length; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append(values[i].ToString(CultureInfo.InvariantCulture));
            }
            sb.Append(']');
            return this;
        }

        public static string Escape(string s)
        {
            StringBuilder o = new StringBuilder(s.Length + 8);
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': o.Append("\\\""); break;
                    case '\\': o.Append("\\\\"); break;
                    case '\n': o.Append("\\n"); break;
                    case '\r': o.Append("\\r"); break;
                    case '\t': o.Append("\\t"); break;
                    default:
                        if (c < 0x20) o.Append("\\u").Append(((int)c).ToString("x4"));
                        else o.Append(c);
                        break;
                }
            }
            return o.ToString();
        }

        public override string ToString() { return sb.ToString() + "}"; }
    }

    internal static partial class Program
    {
        private static int Main(string[] rawArgs)
        {
            // Console.Out defaults to the OEM/ANSI code page when output is redirected,
            // which mangles any non-ASCII window title (measured: "������<brand>...").
            // The parent reads UTF-8, so force it on the way out.
            try
            {
                Console.OutputEncoding = new UTF8Encoding(false);
            }
            catch { /* very old consoles refuse; the ASCII fields still survive */ }

            // Turn on DPI awareness BEFORE anything reads a coordinate. Every number
            // this helper returns - monitor geometry and window rects alike - must be
            // in the same physical-pixel space, otherwise a 150% display reports
            // 2560 wide while window rects arrive in 3840-wide coordinates and the
            // same window flips verdict depending on which number you compare.
            Native.EnsureDpiAware();

            List<string> args = new List<string>();
            foreach (string a in rawArgs) if (a != "--json") args.Add(a);
            if (args.Count == 0) { Console.Error.WriteLine("usage: agent <fg|chain|restore|windows|desktop|move|top|watch|screens|monitor|launch|look|start|run|stop|list|holddesk> [args]"); return 2; }

            string cmd = args[0].ToLowerInvariant();
            try
            {
                switch (cmd)
                {
                    case "fg": return Foreground();
                    case "chain": return Chain(int.Parse(args[1], CultureInfo.InvariantCulture));
                    case "restore": return Restore(long.Parse(args[1], CultureInfo.InvariantCulture));
                    // windows needs a pid and nothing else; without one there is nothing to
                    // enumerate, so say so instead of letting args[1] throw an
                    // ArgumentOutOfRangeException that reads like a crash.
                    // (No inline out declaration here: this file is compiled by the C# 5
                    // compiler that ships with .NET Framework.)
                    case "windows":
                        {
                            int winPid;
                            if (args.Count < 2 || !int.TryParse(args[1], NumberStyles.Integer,
                                                                CultureInfo.InvariantCulture, out winPid))
                            {
                                EmitErr("windows needs a process id: windows <pid>");
                                return 2;
                            }
                            return Windows(winPid);
                        }
                    case "desktop": return Desktop(args.Count > 1 ? args[1] : "Default");
                    // Which desktop am I on? A process started on a private desktop needs
                    // this to find its own windows: OpenInputDesktop answers "Default",
                    // which is somebody else's desktop.
                    case "mydesktop":
                        {
                            Json md = new Json();
                            md.Bool("ok", true)
                              .Str("desktop", Launcher.MyDesktopName())
                              .Str("inputDesktop", Launcher.InputDesktopName())
                              .Int("pid", Process.GetCurrentProcess().Id);
                            Emit(md);
                            return 0;
                        }
                    case "top": return Top();
                    case "screens": return Screens();
                    case "monitor": return Monitor(args.ToArray());
                    case "watch": return Watch(int.Parse(args[1], CultureInfo.InvariantCulture),
                                               args.Count > 2 ? int.Parse(args[2], CultureInfo.InvariantCulture) : 60000);
                    case "move": return Move(int.Parse(args[1], CultureInfo.InvariantCulture),
                                             int.Parse(args[2], CultureInfo.InvariantCulture),
                                             int.Parse(args[3], CultureInfo.InvariantCulture));
                    case "launch": return Launch(args);
                    // Capture a window that is already running on a private desktop.
                    // The caller stays on the user's desktop: measured on this machine,
                    // OpenDesktopW + EnumDesktopWindows + PrintWindow(PW_RENDERFULLCONTENT)
                    // returns a real frame (640x420, 282 distinct colours) without the
                    // capture side ever visiting that desktop or showing a window.
                    case "look": return Look(args);
                    // A desktop that outlives one call: create it, put several programs
                    // on it across separate calls, then tear it down as a unit.
                    // Named desktop + named job is what makes it addressable from a
                    // later process; a per-call desktop cannot be found again.
                    case "start": return DesktopStart(args);
                    case "run": return DesktopRun(args);
                    case "stop": return DesktopStop(args);
                    case "list": return DesktopList();
                    // Internal: the holder that keeps a session desk alive. Lives on the
                    // user's desktop and only waits for its state file to disappear.
                    case "holddesk": return Launcher.HoldDesktopUntilStateGone(args[1], args.Count > 2 ? args[2] : "");
                    // Internal: the detached handle holder that keeps a keepAlive launch
                    // alive. Handles arrive as inherited raw values, not paths.
                    case "hold": return Launcher.Hold(
                        int.Parse(args[1], CultureInfo.InvariantCulture),
                        new IntPtr(long.Parse(args[2], CultureInfo.InvariantCulture)),
                        new IntPtr(long.Parse(args[3], CultureInfo.InvariantCulture)));
                    case "text": return Text(long.Parse(args[1], CultureInfo.InvariantCulture),
                                             args.Count > 2 ? int.Parse(args[2], CultureInfo.InvariantCulture) : 4000);
                    default:
                        Console.Error.WriteLine("unknown command: " + cmd);
                        return 2;
                }
            }
            catch (Exception e)
            {
                Json j = new Json();
                j.Bool("ok", false).Str("error", e.GetType().Name + ": " + e.Message);
                Console.Error.WriteLine(j.ToString());
                return 2;
            }
        }

        private static void Emit(Json j) { Console.Out.Write(j.ToString()); Console.Out.Write('\n'); }

        /// <summary>Machine-readable failure, so the caller never has to parse prose.</summary>
        private static void EmitErr(string msg)
        {
            Json j = new Json();
            j.Bool("ok", false).Str("error", msg);
            Emit(j);
        }

        private static int Foreground()
        {
            IntPtr h = Native.GetForegroundWindow();
            int pid = Native.PidOf(h);
            RECT r = new RECT();
            Native.GetWindowRect(h, out r);
            Json j = new Json();
            j.Bool("ok", true)
             .Str("platform", "win32")
             .Int("hwnd", (long)h)
             .Int("pid", pid)
             .Str("name", Native.ProcName(pid))
             .Str("title", Native.TitleOf(h))
             .Str("class", Native.ClassOf(h))
             .Str("rect", Native.RectText(r))
             .IntArray("chain", pid > 0 ? Native.Chain(pid, 12) : new int[0]);
            Emit(j);
            return 0;
        }

        private static int Chain(int pid)
        {
            Json j = new Json();
            j.Bool("ok", true).Int("pid", pid).IntArray("chain", Native.Chain(pid, 12));
            Emit(j);
            return 0;
        }

        // Read a window's visible text through UI Automation.
        //
        // This is the "what does it actually say" half of a capture: a picture tells a
        // model the layout, but the text tells it what is on screen without having to
        // read pixels. It never takes the foreground — UIA reads the tree as it is.
        private static int Text(long hwnd, int maxChars)
        {
            Json j = new Json();
            IntPtr h = new IntPtr(hwnd);
            if (!Native.IsWindow(h))
            {
                j.Bool("ok", false).Str("error", "no such window: " + hwnd);
                Emit(j);
                return 2;
            }
            int pid = Native.PidOf(h);
            Native.TextResult r = Native.ReadText(h, maxChars);
            j.Bool("ok", true)
             .Int("hwnd", hwnd)
             .Int("pid", pid)
             .Str("name", Native.ProcName(pid))
             .Str("title", Native.TitleOf(h))
             .Str("text", r.Text)
             .Int("chars", r.Text == null ? 0 : r.Text.Length)
             .Int("elements", r.Elements);
            if (!string.IsNullOrEmpty(r.Error)) j.Str("error", r.Error);
            Emit(j);
            return 0;
        }

        private static int Restore(long hwnd)
        {
            IntPtr before = Native.GetForegroundWindow();
            int beforePid = Native.PidOf(before);
            bool ok = Native.ForceForeground(new IntPtr(hwnd));
            IntPtr now = Native.GetForegroundWindow();
            int nowPid = Native.PidOf(now);
            Json j = new Json();
            j.Bool("ok", ok)
             .Int("requested", hwnd)
             .Str("beforeName", Native.ProcName(beforePid))
             .Int("nowHwnd", (long)now)
             .Int("nowPid", nowPid)
             .Str("nowName", Native.ProcName(nowPid))
             .IntArray("after", nowPid > 0 ? Native.Chain(nowPid, 12) : new int[0]);
            Emit(j);
            return ok ? 0 : 3;
        }

        private static int Windows(int pid)
        {
            StringBuilder items = new StringBuilder();
            int count = 0;
            foreach (IntPtr h in Native.WindowsOf(pid))
            {
                if (!Native.IsWindow(h)) continue;
                RECT r = new RECT();
                if (!Native.GetWindowRect(h, out r)) continue;
                Json w = new Json();
                w.Int("hwnd", (long)h)
                 .Str("class", Native.ClassOf(h))
                 .Str("title", Native.TitleOf(h))
                 .Int("x", r.Left).Int("y", r.Top)
                 .Int("width", r.Right - r.Left).Int("height", r.Bottom - r.Top)
                 .Bool("visible", Native.IsWindowVisible(h));
                if (count > 0) items.Append(',');
                items.Append(w.ToString());
                count++;
            }
            Json j = new Json();
            j.Bool("ok", true).Int("pid", pid).Raw("windows", "[" + items + "]");
            Emit(j);
            return count > 0 ? 0 : 2;
        }

        // Visible top-level windows of a named desktop.
        //
        // The capture tools only ever looked at the input desktop, which is right for
        // proving "nothing appeared on the user's screen" but leaves a hole: a target
        // started on a private desktop is invisible to every finder, so "start it, find
        // it, capture it" breaks in the middle. This answers the other question.
        //
        // ok=false when the desktop cannot be opened (gone, or no access) - the caller
        // must be able to tell "no windows" from "I could not look".
        private static int Desktop(string name)
        {
            List<Native.WinEntry> list = Native.SnapshotDesktop(name);
            if (list == null)
            {
                Json bad = new Json();
                bad.Bool("ok", false).Str("desktop", name)
                   .Str("error", "could not open desktop \"" + name + "\" for reading");
                Emit(bad);
                return 2;
            }
            Json j = new Json();
            j.Bool("ok", true)
             .Str("desktop", name)
             .Int("count", list.Count)
             .Raw("windows", Native.SnapshotJson(list));
            Emit(j);
            return 0;
        }

        // A single desktop snapshot: every visible top-level window plus the
        // foreground row. This is the "before" and "after" of the window diff.
        // Real monitor geometry, one row per display, plus which one is primary.
        //
        // The window-diff proof needs this: "outside the screen" used to mean
        // x <= -10000, but the operator's 2026-12-10 rule is narrower - a window
        // only counts as acceptable if it sits fully inside the PRIMARY monitor's
        // work area. A window parked at x = -1286 is on the second monitor, which
        // is a violation, and the old test called it "offscreen" and therefore fine.
        //
        // Coordinates are the same space GetWindowRect returns: physical pixels
        // when the process is DPI aware. SetProcessDPIAware is called in Main so
        // both agree; without it a 150% display would report 2560 wide while
        // window rects came back in 3840-wide physical pixels.
        //
        // The report therefore states which ruler it used instead of leaving the
        // caller to assume. A reader who sees 3840 can trust it; one who sees 2560
        // knows the number is logical and a window at x=2798 is not out of bounds.
        private static int Screens()
        {
            List<Native.MonitorEntry> mons = Native.EnumMonitors();
            Json j = new Json();
            j.Bool("ok", true);

            // Proof that the awareness call actually took effect. On a 150% display
            // these two disagree only when the process is NOT aware, which is
            // exactly the case that produced a wrong verdict before.
            bool aware = IsProcessDpiAwareSafe();
            int[] caps = Native.PhysicalScreenSize();
            StringBuilder sb = new StringBuilder();
            sb.Append('[');
            int primary = -1;
            for (int i = 0; i < mons.Count; i++)
            {
                Native.MonitorEntry m = mons[i];
                if (i > 0) sb.Append(',');
                Json o = new Json();
                o.Int("index", i)
                 .Bool("primary", m.Primary)
                 .Raw("full", "{\"x\":" + m.X + ",\"y\":" + m.Y + ",\"w\":" + m.W + ",\"h\":" + m.H + "}")
                 .Raw("work", "{\"x\":" + m.WorkX + ",\"y\":" + m.WorkY
                              + ",\"w\":" + m.WorkW + ",\"h\":" + m.WorkH + "}");
                sb.Append(o.ToString());
                if (m.Primary) primary = i;
            }
            sb.Append(']');
            j.Int("primary", primary).Raw("monitors", sb.ToString());
            // Coordinate space label: "physical" means DPI aware, "logical" means the
            // OS is scaling our numbers down and every rect comparison is suspect.
            j.Bool("dpiAware", aware);
            j.Raw("space", aware ? "\"physical\"" : "\"logical\"");
            if (caps != null)
            {
                j.Raw("deviceCaps", "{\"desktopW\":" + caps[0] + ",\"desktopH\":" + caps[1]
                                    + ",\"horzRes\":" + caps[2] + ",\"vertRes\":" + caps[3]
                                    + ",\"logPixelsX\":" + caps[4] + "}");
            }
            Emit(j);
            return 0;
        }

        // Ask the OS whether we are DPI aware, tolerating very old systems where the
        // export is missing (it is Windows 7+, but a missing answer must not crash
        // the whole report).
        private static bool IsProcessDpiAwareSafe()
        {
            try { return Native.EnsureDpiAware(); }
            catch { return false; }
        }

        /// <summary>
        /// Ask the system which display owns a window, by handle. Exposed to the
        /// parent so the JS side never has to decide by comparing coordinates - the
        /// previous rule did that and mis-called a 3840-wide screen "out of bounds
        /// at 2560".
        /// </summary>
        private static int Monitor(string[] args)
        {
            if (args.Length < 2) { EmitErr("monitor needs a hwnd"); return 2; }
            IntPtr hwnd;
            try { hwnd = new IntPtr(long.Parse(args[1])); }
            catch { EmitErr("bad hwnd: " + args[1]); return 2; }

            Json j = new Json();
            bool alive = Native.IsWindowSafe(hwnd);
            j.Bool("ok", true).Bool("alive", alive);

            Native.MonitorEntry? m = alive ? Native.MonitorOfWindow(hwnd) : null;
            if (m == null)
            {
                j.Bool("answered", false);
                Emit(j);
                return 0;
            }
            Native.MonitorEntry v = m.Value;
            j.Bool("answered", true)
             .Bool("primary", v.Primary)
             .Raw("full", "{\"x\":" + v.X + ",\"y\":" + v.Y + ",\"w\":" + v.W + ",\"h\":" + v.H + "}")
             .Raw("work", "{\"x\":" + v.WorkX + ",\"y\":" + v.WorkY
                          + ",\"w\":" + v.WorkW + ",\"h\":" + v.WorkH + "}")
             .Bool("dpiAware", IsProcessDpiAwareSafe());
            // Cross-check the window-handle answer with the point answer at the
            // window's own centre. They disagree only when the window straddles two
            // displays, which is itself worth reporting.
            Native.RECT r;
            if (Native.TryGetWindowRect(hwnd, out r))
            {
                int cx = (r.Left + r.Right) / 2;
                int cy = (r.Top + r.Bottom) / 2;
                Native.MonitorEntry? pm = Native.MonitorOfPoint(cx, cy);
                if (pm != null)
                {
                    Native.MonitorEntry pv = pm.Value;
                    j.Bool("centerAgrees", pv.Primary == v.Primary && pv.X == v.X && pv.Y == v.Y);
                }
                j.Raw("rect", "{\"x\":" + r.Left + ",\"y\":" + r.Top
                              + ",\"w\":" + (r.Right - r.Left) + ",\"h\":" + (r.Bottom - r.Top) + "}");
            }
            Emit(j);
            return 0;
        }

        private static int Top()
        {
            List<Native.WinEntry> list = Native.SnapshotVisible();
            IntPtr fgh = Native.GetForegroundWindow();
            int fgpid = Native.PidOf(fgh);
            Json j = new Json();
            j.Bool("ok", true)
             .Int("count", list.Count)
             .Int("fgHwnd", (long)fgh)
             .Int("fgPid", fgpid)
             .Str("fgName", Native.ProcName(fgpid))
             .Raw("windows", Native.SnapshotJson(list));
            Emit(j);
            return 0;
        }

        // Foreground changes recorded by the WinEvent hook between poll ticks.
        // A 250 ms poll cannot see a flash that lasts 60 ms; an out-of-context
        // EVENT_SYSTEM_FOREGROUND hook sees every activation the OS dispatches.
        private static readonly object evtLock = new object();
        private static readonly System.Collections.Generic.List<int[]> evtQueue = new System.Collections.Generic.List<int[]>();
        private static Native.WinEventProc evtProc; // keep alive: GC would collect the thunk
        private static IntPtr evtHook = IntPtr.Zero;

        // EVENT_SYSTEM_FOREGROUND = 0x0003, WINEVENT_OUTOFCONTEXT = 0x0000, WINEVENT_SKIPOWNPROCESS = 0x0002
        private static void OnForegroundEvent(IntPtr hook, uint evt, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
        {
            if (idObject != 0) return; // only the window itself, not its children
            int pid = Native.PidOf(hwnd);
            lock (evtLock)
            {
                if (evtQueue.Count < 4000) evtQueue.Add(new int[] { (int)hwnd.ToInt64(), pid });
            }
        }

        private static void HookLoop()
        {
            evtProc = new Native.WinEventProc(OnForegroundEvent);
            evtHook = Native.SetWinEventHook(0x0003, 0x0003, IntPtr.Zero, evtProc, 0, 0, 0x0000);
            if (evtHook == IntPtr.Zero) return;
            Native.MSG msg;
            while (!volatileStop)
            {
                while (Native.PeekMessage(out msg, IntPtr.Zero, 0, 0, 1))
                {
                    Native.TranslateMessage(ref msg);
                    Native.DispatchMessage(ref msg);
                }
                Thread.Sleep(5);
            }
            Native.UnhookWinEvent(evtHook);
            evtHook = IntPtr.Zero;
        }

        // Continuous timeline of *small* snapshot rows, one JSON object per line:
        //   {"t":<ms>,"fgHwnd":h,"fgPid":n,"fgName":"x","fgTitle":"y","count":n,"src":"poll|event"}
        // Deliberately no per-window payload: with ~30 windows a full row is ~5 KB and
        // fills the 4 KB pipe after one frame, deadlocking parent and child. The full
        // window set is captured once before and once after via `top`; this stream only
        // has to prove the foreground and the visible-window count never changed mid-run.
        private static int Watch(int intervalMs, int maxMs)
        {
            if (intervalMs < 50) intervalMs = 50;
            if (intervalMs > 5000) intervalMs = 5000;
            if (maxMs < intervalMs) maxMs = intervalMs;

            volatileStop = false;
            Thread reader = new Thread(delegate()
            {
                try { while (Console.In.ReadLine() != null) { } }
                catch { }
                volatileStop = true;
            });
            reader.IsBackground = true;
            reader.Start();

            Thread hooker = new Thread(new ThreadStart(HookLoop));
            hooker.IsBackground = true;
            hooker.Start();

            Stopwatch clock = Stopwatch.StartNew();
            int lastPid = -1;
            long lastHwnd = -1;
            while (!volatileStop && clock.ElapsedMilliseconds <= maxMs)
            {
                // Drain hook events first: they carry the transients the poll misses.
                int[][] pending;
                lock (evtLock)
                {
                    pending = evtQueue.ToArray();
                    evtQueue.Clear();
                }
                for (int i = 0; i < pending.Length; i++)
                {
                    int h = pending[i][0];
                    int p = pending[i][1];
                    if (h == lastHwnd && p == lastPid) continue; // same as what we already reported
                    lastHwnd = h;
                    lastPid = p;
                    EmitRow(clock.ElapsedMilliseconds, (IntPtr)h, p, -1, "event");
                }

                int count = Native.SnapshotVisible().Count;
                IntPtr fgh = Native.GetForegroundWindow();
                int fgpid = Native.PidOf(fgh);
                lastHwnd = (long)fgh;
                lastPid = fgpid;
                EmitRow(clock.ElapsedMilliseconds, fgh, fgpid, count, "poll");
                Thread.Sleep(intervalMs);
            }
            return 0;
        }

        private static void EmitRow(long t, IntPtr fgh, int fgpid, int count, string src)
        {
            Json j = new Json();
            j.Bool("ok", true)
             .Int("t", t)
             .Int("fgHwnd", (long)fgh)
             .Int("fgPid", fgpid)
             .Str("fgName", Native.ProcName(fgpid))
             .Str("fgTitle", Native.TitleOf(fgh))
             .Int("count", count < 0 ? 0 : count)
             .Str("src", src);
            Console.Out.Write(j.ToString());
            Console.Out.Write('\n');
            Console.Out.Flush();
        }

        // Set by the stdin reader thread when the parent closes the pipe.
        private static volatile bool volatileStop;

        // launch <exe> <workdir> <waitMs> [--visible] [--json-args <json array>] -- <target args...>
        //
        // Starts a GUI program on a desktop the user is not looking at, so its window
        // can never appear on screen, enter the taskbar, show in Alt-Tab, or take the
        // foreground. Reports the desktop it used, the pid, the exit code, and - the
        // load-bearing part - proof that the user's desktop did not change.
        //
        // The whole point is that this is not a capture. Capturing a visible window and
        // hiding it afterwards is what an agent does when it has no choice; launching
        // somewhere invisible is what it should have been doing from the start.
        private static int Launch(List<string> args)
        {
            if (args.Count < 4)
            {
                Console.Error.WriteLine("usage: agent launch <exe> <workdir> <waitMs> [--visible] [--keep-alive] [--] [args...]");
                return 2;
            }

            string exe = args[1];
            string workDir = args[2];
            int waitMs = int.Parse(args[3], CultureInfo.InvariantCulture);

            bool visible = false;
            bool keepAlive = false;
            int i = 4;
            for (; i < args.Count; i++)
            {
                if (args[i] == "--visible") { visible = true; continue; }
                if (args[i] == "--keep-alive") { keepAlive = true; continue; }
                if (args[i] == "--") { i++; break; }
                break;
            }
            List<string> target = new List<string>();
            for (; i < args.Count; i++) target.Add(args[i]);

            // Quote only when the argument needs it. A path ending in a backslash followed
            // by a closing quote is a literal quote to CommandLineToArgvW - the exact bug
            // that made Qt capture silently write nothing for hours.
            StringBuilder cmd = new StringBuilder();
            cmd.Append(Quote(exe));
            foreach (string t in target) cmd.Append(' ').Append(Quote(t));

            List<Native.WinEntry> before = Native.SnapshotVisible();
            IntPtr fgBefore = Native.GetForegroundWindow();
            int fgBeforePid = Native.PidOf(fgBefore);

            string desktop, err;
            IntPtr job, hProc, hDesk;
            int pid = Launcher.Start(exe, cmd.ToString(), workDir, visible, keepAlive,
                out desktop, out err, out job, out hProc, out hDesk);

            Json j = new Json();
            if (pid == 0)
            {
                j.Bool("ok", false).Str("error", err).Str("commandLine", cmd.ToString());
                Emit(j);
                return 4;
            }

            j.Bool("ok", true)
             .Int("pid", pid)
             .Str("exe", exe)
             .Str("commandLine", cmd.ToString())
             .Str("desktop", desktop)
             .Bool("privateDesktop", !visible)
             .Bool("jobObject", job != IntPtr.Zero)
             .Str("inputDesktop", Launcher.InputDesktopName());

            // While the target runs, watch what the user would actually experience.
            //
            // Sampled continuously, not compared before/after. Two measured reasons:
            //   - a target that is still running when the wait expires gets killed, and
            //     its window is gone by the time the closing snapshot is taken, so a
            //     before/after diff reports zero and the run looks clean when it was not;
            //   - unrelated programs open and close windows of their own during the run
            //     (measured: the Sogou input method raised a window mid-test and a naive
            //     diff attributed it to us). Only windows whose process chain reaches
            //     our launched pid count as ours.
            int maxSeen = 0;
            bool everOnUserDesktop = false;
            long started = Environment.TickCount;
            bool timedOut = false;
            int exitCode = 0;

            HashSet<long> beforeIds = new HashSet<long>();
            foreach (Native.WinEntry e in before) beforeIds.Add(e.Hwnd.ToInt64());

            Dictionary<long, Native.WinEntry> oursOnScreen = new Dictionary<long, Native.WinEntry>();
            int maxVisible = 0;
            long maxVisibleAt = 0;

            if (waitMs > 0)
            {
                const int slice = 100;
                int waited = 0;
                while (waited < waitMs)
                {
                    int step = Math.Min(slice, waitMs - waited);
                    exitCode = Launcher.WaitExit(hProc, step, out timedOut);
                    if (!timedOut) break;
                    waited += step;
                    maxSeen = Math.Max(maxSeen, Launcher.JobProcessCount(job));
                    if (!visible && Launcher.InputDesktopName() == desktop) everOnUserDesktop = true;

                    // Mid-run sample: which newly appeared visible windows belong to us.
                    List<Native.WinEntry> now = Native.SnapshotVisible();
                    int mine = 0;
                    foreach (Native.WinEntry e in now)
                    {
                        if (beforeIds.Contains(e.Hwnd.ToInt64())) continue;
                        if (!IsOurs(e.Pid, pid)) continue;
                        mine++;
                        if (!oursOnScreen.ContainsKey(e.Hwnd.ToInt64()))
                        {
                            oursOnScreen[e.Hwnd.ToInt64()] = e;
                            maxVisibleAt = (long)(Environment.TickCount - started);
                        }
                    }
                    if (mine > maxVisible) maxVisible = mine;
                }
            }

            int elapsed = (int)(Environment.TickCount - started);

            // Under keepAlive, reaching waitMs is the expected outcome, not a timeout: the
            // caller asked us to watch for a while and then leave the target running. Only
            // report timedOut when we are about to kill the tree because time ran out.
            if (keepAlive && timedOut) timedOut = false;

            // Whether the target survives this call is a real API decision, not an
            // implementation detail - a "start a dev server, then screenshot it" flow
            // cannot work if the server dies when the first call returns.
            //
            // The kill-on-close job means closing our handles IS the teardown, and that
            // used to happen unconditionally. Measured before this was fixed: a child
            // appending to a file every 200 ms stopped at exactly waitMs, at 0, 1500 and
            // 3000 alike.
            //
            // keepAlive hands the job and desktop handles to a detached holder that waits
            // for the root process, so the tree lives until it exits on its own and then
            // gets cleaned up anyway. Without keepAlive the old behaviour stands: stop it
            // here, because an orphan with no trace back to this run is worse.
            bool stillRunning = false;
            string holderError = null;

            if (keepAlive && !visible)
            {
                if (Launcher.DetachToHolder(pid, job, hDesk, out holderError))
                {
                    // The holder owns the handles now. Closing them here would kill the
                    // tree through kill-on-close, which is exactly what we are avoiding.
                    stillRunning = !timedOut && Launcher.IsProcessAlive(pid);
                }
                else
                {
                    // Could not hand off. Falling back to the killing path is the honest
                    // option: report it rather than pretend the target is alive.
                    if (timedOut) Launcher.KillTree(job);
                    Launcher.CloseAll(job, hProc, hDesk);
                }
            }
            else
            {
                if (timedOut) Launcher.KillTree(job);
                Launcher.CloseAll(job, hProc, hDesk);
            }
            Thread.Sleep(80);

            IntPtr fgAfter = Native.GetForegroundWindow();
            int fgAfterPid = Native.PidOf(fgAfter);
            bool fgChanged = fgAfterPid != fgBeforePid;
            bool weTookForeground = IsOurs(fgAfterPid, pid);

            List<Native.WinEntry> added = new List<Native.WinEntry>(oursOnScreen.Values);

            j.Bool("timedOut", timedOut)
             .Int("exitCode", exitCode)
             .Int("elapsedMs", elapsed)
             .Int("peakProcesses", maxSeen)
             .Bool("desktopBecameInput", everOnUserDesktop)
             .Int("windowsBefore", before.Count)
             .Int("windowsAfter", Native.SnapshotVisible().Count)
             .Int("addedOnScreen", (long)added.Count)
             .Raw("addedWindows", Native.SnapshotJson(added))
             .Int("fgBeforePid", fgBeforePid)
             .Str("fgBeforeName", Native.ProcName(fgBeforePid))
             .Int("fgAfterPid", fgAfterPid)
             .Str("fgAfterName", Native.ProcName(fgAfterPid))
             .Bool("stoleForeground", weTookForeground)
             .Bool("stillRunning", stillRunning)
             .Bool("keepAlive", keepAlive)
             .Raw("fgAfterChain", ChainJson(fgAfterPid));

            if (holderError != null) j.Str("holderError", holderError);

            // One sentence an agent (or a human) can act on without parsing numbers.
            string verdict;
            if (visible)
            {
                verdict = added.Count > 0
                    ? "反向验证：本次故意在用户桌面上启动，" + added.Count + " 个窗口出现在屏幕上 —— 检测有效"
                    : "反向验证失效：这次故意可见启动，却没有观察到新窗口，检测本身不可信";
            }
            else if (added.Count == 0 && !weTookForeground && !fgChanged)
            {
                verdict = "目标在私密桌面 " + desktop + " 上运行，用户桌面窗口 " + before.Count + "→" + Native.SnapshotVisible().Count + "，前台未变（" + Native.ProcName(fgBeforePid) + "）";
            }
            else if (added.Count == 0 && !weTookForeground)
            {
                verdict = "无我方窗口进入屏幕；前台由 " + Native.ProcName(fgBeforePid) + " 变为 " + Native.ProcName(fgAfterPid) + "，归属链不含目标 pid，判定为外部切换";
            }
            else
            {
                verdict = "违规：" + added.Count + " 个窗口出现在用户桌面" + (weTookForeground ? "，且目标进程抢走了前台 " + ProcNameFor(fgAfterPid) : "");
            }
            j.Str("verdict", verdict);

            Launcher.CloseAll(job, hProc, hDesk);
            Emit(j);
            return weTookForeground || (added.Count > 0 && !visible) ? 5 : 0;
        }

        // Does this pid belong to the process tree we launched? Walks ParentProcessId
        // up to 12 levels and compares against the launched pid. Without this the diff
        // blames us for whatever else happened to open a window during the run -
        // measured: the Sogou input method raised a window mid-test and a naive
        // before/after diff reported it as our leak.
        private static bool IsOurs(int candidate, int ourRoot)
        {
            if (candidate <= 0 || ourRoot <= 0) return false;
            if (candidate == ourRoot) return true;
            int[] chain = Native.Chain(candidate, 12);
            foreach (int p in chain) if (p == ourRoot) return true;
            return false;
        }

        private static string ProcNameFor(int pid) { return Native.ProcName(pid); }

        // Quote an argument for CommandLineToArgvW. No quoting when it has neither a
        // space nor a tab - a trailing backslash right before a closing quote would
        // escape that quote and corrupt the argument.
        internal static string QuoteForCommandLine(string s) { return Quote(s); }

        private static string Quote(string s)
        {
            if (s.Length == 0) return "\"\"";
            bool needs = false;
            foreach (char c in s) if (c == ' ' || c == '\t') { needs = true; break; }
            if (!needs) return s;
            StringBuilder o = new StringBuilder(s.Length + 8);
            o.Append('"');
            for (int k = 0; k < s.Length; k++)
            {
                if (s[k] == '"') o.Append('\\').Append('"');
                else if (s[k] == '\\')
                {
                    int run = 0;
                    while (k < s.Length && s[k] == '\\') { run++; k++; }
                    k--;
                    if (k + 1 == s.Length) o.Append('\\', run * 2);
                    else if (s[k + 1] == '"') o.Append('\\', run * 2 + 1);
                    else o.Append('\\', run);
                }
                else o.Append(s[k]);
            }
            o.Append('"');
            return o.ToString();
        }

        private static string ChainJson(int pid)
        {
            int[] chain = Native.Chain(pid, 12);
            StringBuilder o = new StringBuilder("[");
            for (int k = 0; k < chain.Length; k++)
            {
                if (k > 0) o.Append(',');
                o.Append(chain[k].ToString(CultureInfo.InvariantCulture));
            }
            o.Append(']');
            return o.ToString();
        }


        // Move just the position (never the size), never activating. Used both to push
        // a freshly started native window off-screen and to put it back.
        private static int Move(int pid, int x, int y)
        {
            IntPtr best = IntPtr.Zero;
            long bestArea = 0;
            RECT bestRect = new RECT();
            foreach (IntPtr h in Native.WindowsOf(pid))
            {
                if (!Native.IsWindow(h)) continue;
                RECT r = new RECT();
                if (!Native.GetWindowRect(h, out r)) continue;
                long area = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
                if (area > bestArea) { bestArea = area; best = h; bestRect = r; }
            }
            int beforePid = Native.PidOf(Native.GetForegroundWindow());
            Json j = new Json();
            if (best == IntPtr.Zero) { j.Bool("ok", false).Str("error", "no window for pid " + pid); Emit(j); return 2; }

            string from = Native.RectText(bestRect);
            bool moved = Native.SetWindowPos(best, IntPtr.Zero, x, y, 0, 0, Native.SwpNoActivate);
            Thread.Sleep(120);
            RECT after = new RECT();
            Native.GetWindowRect(best, out after);
            int afterPid = Native.PidOf(Native.GetForegroundWindow());
            j.Bool("ok", moved)
             .Int("hwnd", (long)best)
             .Str("from", from)
             .Str("to", Native.RectText(after))
             .Bool("stillAlive", Native.IsWindow(best))
             .Int("fgBeforePid", beforePid)
             .Int("fgAfterPid", afterPid)
             .Bool("stoleForeground", afterPid != beforePid);
            Emit(j);
            return moved ? 0 : 2;
        }
    }
}
