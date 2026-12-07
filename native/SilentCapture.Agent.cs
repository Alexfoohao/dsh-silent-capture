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
    internal static class Native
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

        public static string SnapshotJson(List<WinEntry> list)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append('[');
            for (int i = 0; i < list.Count; i++)
            {
                WinEntry e = list[i];
                if (i > 0) sb.Append(',');
                Json w = new Json();
                w.Int("hwnd", (long)e.Hwnd)
                 .Int("pid", e.Pid)
                 .Str("class", e.Class)
                 .Str("title", e.Title)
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

        public static string RectText(RECT r)
        {
            return (r.Right - r.Left) + "x" + (r.Bottom - r.Top) + "@" + r.Left + "," + r.Top;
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

    internal static class Program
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

            List<string> args = new List<string>();
            foreach (string a in rawArgs) if (a != "--json") args.Add(a);
            if (args.Count == 0) { Console.Error.WriteLine("usage: agent <fg|chain|restore|windows|move|top|watch> [args]"); return 2; }

            string cmd = args[0].ToLowerInvariant();
            try
            {
                switch (cmd)
                {
                    case "fg": return Foreground();
                    case "chain": return Chain(int.Parse(args[1], CultureInfo.InvariantCulture));
                    case "restore": return Restore(long.Parse(args[1], CultureInfo.InvariantCulture));
                    case "windows": return Windows(int.Parse(args[1], CultureInfo.InvariantCulture));
                    case "top": return Top();
                    case "watch": return Watch(int.Parse(args[1], CultureInfo.InvariantCulture),
                                               args.Count > 2 ? int.Parse(args[2], CultureInfo.InvariantCulture) : 60000);
                    case "move": return Move(int.Parse(args[1], CultureInfo.InvariantCulture),
                                             int.Parse(args[2], CultureInfo.InvariantCulture),
                                             int.Parse(args[3], CultureInfo.InvariantCulture));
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

        // A single desktop snapshot: every visible top-level window plus the
        // foreground row. This is the "before" and "after" of the window diff.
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
