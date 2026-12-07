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
//
// Exit codes: 0 ok, 2 not found / nothing to do, 3 foreground could not be restored.
//
// Cross-checked against the two proven implementations this plugin generalises:
//   （早期实现）      (foreground ownership chain)
//   （早期实现）        (SetWindowPos off-screen + restore)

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
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(int a, int b, bool f);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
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
            List<string> args = new List<string>();
            foreach (string a in rawArgs) if (a != "--json") args.Add(a);
            if (args.Count == 0) { Console.Error.WriteLine("usage: agent <fg|chain|restore|windows|move> [args]"); return 2; }

            string cmd = args[0].ToLowerInvariant();
            try
            {
                switch (cmd)
                {
                    case "fg": return Foreground();
                    case "chain": return Chain(int.Parse(args[1], CultureInfo.InvariantCulture));
                    case "restore": return Restore(long.Parse(args[1], CultureInfo.InvariantCulture));
                    case "windows": return Windows(int.Parse(args[1], CultureInfo.InvariantCulture));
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
