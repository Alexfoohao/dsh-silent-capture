// SilentCapture.Desktop.cs - 一张桌面跨调用复用：start / run / stop / list。
//
// 前面几个命令都是「一次调用一张桌面」：launch 建一张、目标活它也活、目标死它就没。
// 这够用来「起一个程序看看它长什么样」，但不够用来「起一个环境，然后往里面反复塞
// 程序」——比如先起一个开发服务器，再在里面跑测试、跑截图、跑交互，最后一起收掉。
//
// 这里换成有名字的、能跨调用寻址的一套东西：
//
//   桌面   用名字寻址（SCDesk_...），靠一个 holder 进程握着句柄活着
//   作业   用名字寻址（SCJob_...），这样另一个进程也能把新目标塞进同一棵树
//   状态   一个 JSON 文件，记桌面名、作业名、holder pid
//
// 为什么要给作业起名字：kill-on-close 的作业对象必须先有句柄才能 assign，而
// 「先 start 再 run」是两个进程。句柄不能跨进程随便传，但名字可以——
// OpenJobObjectW 按名字拿第二个句柄，两边指同一个作业对象。
//
// 为什么不把桌面句柄传给 holder：不必传。holder 自己 OpenDesktopW 拿一个独立
// 句柄，两边各自持有，我们先退出也不影响它。少一层句柄继承就少一类
// 「以为传了其实没传」的错误。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace SilentCapture
{
    /// <summary>
    /// 跨调用复用的桌面 + 作业。状态落在 %TEMP%\sc-desktops\&lt;desktop&gt;.json。
    /// </summary>
    internal static class DeskStore
    {
        public static string Root
        {
            get
            {
                string t = Environment.GetEnvironmentVariable("TEMP");
                if (string.IsNullOrEmpty(t)) t = Path.GetTempPath();
                return Path.Combine(t, "sc-desktops");
            }
        }

        public static string StatePath(string desktop)
        {
            return Path.Combine(Root, desktop + ".json");
        }

        /// <summary>
        /// 一个活的会话：桌面名、作业名、holder pid。
        ///
        /// 刻意不用 System.Text.Json：这台机器上 csc 走 .NET Framework 4.0 的编译器，
        /// 没有那个库。字段少且固定，手写读写比引一个序列化器稳。
        /// </summary>
        public sealed class Session
        {
            public string Desktop = "";
            public string JobName = "";
            public int HolderPid;
            public string CreatedUtc = "";
            public string Label = "";

            public string ToJson()
            {
                Json j = new Json();
                j.Str("desktop", Desktop)
                 .Str("jobName", JobName)
                 .Int("holderPid", HolderPid)
                 .Str("createdUtc", CreatedUtc)
                 .Str("label", Label);
                return j.ToString();
            }

            /// <summary>从我们自己的扁平 JSON 里取字段。只认这几个键，别的忽略。</summary>
            public static Session Parse(string text)
            {
                if (string.IsNullOrEmpty(text)) return null;
                Session s = new Session();
                s.Desktop = StringField(text, "desktop");
                s.JobName = StringField(text, "jobName");
                string hp = NumberField(text, "holderPid");
                int hpid;
                if (int.TryParse(hp, NumberStyles.Integer, CultureInfo.InvariantCulture, out hpid)) s.HolderPid = hpid;
                s.CreatedUtc = StringField(text, "createdUtc");
                s.Label = StringField(text, "label");
                if (string.IsNullOrEmpty(s.Desktop)) return null;
                return s;
            }

            private static string StringField(string text, string key)
            {
                string needle = "\"" + key + "\":\"";
                int at = text.IndexOf(needle, StringComparison.Ordinal);
                if (at < 0) return "";
                int start = at + needle.Length;
                StringBuilder sb = new StringBuilder();
                for (int i = start; i < text.Length; i++)
                {
                    char c = text[i];
                    if (c == '\\' && i + 1 < text.Length)
                    {
                        char n = text[i + 1];
                        if (n == '"') { sb.Append('"'); i++; continue; }
                        if (n == '\\') { sb.Append('\\'); i++; continue; }
                        if (n == 'n') { sb.Append('\n'); i++; continue; }
                        if (n == 'r') { sb.Append('\r'); i++; continue; }
                        if (n == 't') { sb.Append('\t'); i++; continue; }
                        sb.Append(c);
                        continue;
                    }
                    if (c == '"') return sb.ToString();
                    sb.Append(c);
                }
                return sb.ToString();
            }

            private static string NumberField(string text, string key)
            {
                string needle = "\"" + key + "\":";
                int at = text.IndexOf(needle, StringComparison.Ordinal);
                if (at < 0) return "";
                int s = at + needle.Length;
                int e = s;
                while (e < text.Length && (char.IsDigit(text[e]) || text[e] == '-')) e++;
                return text.Substring(s, e - s);
            }
        }

        public static void Save(Session s)
        {
            try
            {
                Directory.CreateDirectory(Root);
                File.WriteAllText(StatePath(s.Desktop), s.ToJson(), new UTF8Encoding(false));
            }
            catch { }
        }

        public static Session Load(string desktop)
        {
            try
            {
                string p = StatePath(desktop);
                if (!File.Exists(p)) return null;
                return Session.Parse(File.ReadAllText(p, Encoding.UTF8));
            }
            catch { return null; }
        }

        public static void Remove(string desktop)
        {
            try { File.Delete(StatePath(desktop)); } catch { }
        }

        public static List<Session> All()
        {
            List<Session> list = new List<Session>();
            try
            {
                if (!Directory.Exists(Root)) return list;
                foreach (string f in Directory.GetFiles(Root, "*.json"))
                {
                    try
                    {
                        Session s = Session.Parse(File.ReadAllText(f, Encoding.UTF8));
                        if (s != null) list.Add(s);
                    }
                    catch { }
                }
            }
            catch { }
            return list;
        }
    }

    internal static partial class Launcher
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool IsWindow(IntPtr h);

        [DllImport("user32.dll")]
        private static extern int GetWindowThreadProcessId(IntPtr h, out int pid);

        // 作业访问权限要按用途分开给，不能一律 ALL_ACCESS。
        //
        // 实测：用 JOB_OBJECT_ALL_ACCESS(0x1F001F) 去 OpenJobObjectW 拿 holder 建的
        // 作业，AssignProcessToJobObject 返回 err=5（拒绝访问）——句柄拿到了，但没有
        // 真正能用的 assign 权限。ALL_ACCESS 里含 JOB_OBJECT_SET_SECURITY_ATTRIBUTES
        // 这类本进程用不上的位，句柄被降权。
        //
        // 分开给之后：
        //   assign 需要 ASSIGN_PROCESS + SET_ATTRIBUTES + QUERY
        //   query  只需要 QUERY
        //   kill   需要 TERMINATE
        private const uint JOB_OBJECT_ASSIGN_PROCESS = 0x0001;
        private const uint JOB_OBJECT_SET_ATTRIBUTES = 0x0002;
        private const uint JOB_OBJECT_QUERY = 0x0004;
        private const uint JOB_OBJECT_TERMINATE = 0x0008;

        private const uint JOB_ACCESS_ASSIGN = JOB_OBJECT_ASSIGN_PROCESS | JOB_OBJECT_SET_ATTRIBUTES | JOB_OBJECT_QUERY;
        private const uint JOB_ACCESS_QUERY = JOB_OBJECT_QUERY;
        private const uint JOB_ACCESS_KILL = JOB_OBJECT_TERMINATE | JOB_OBJECT_QUERY;

        /// <summary>
        /// 建一张命名的桌面，返回它的句柄（调用方负责 CloseDesktop）。
        ///
        /// 与 Start() 内部那段的差别只是起点：这里允许指定名字，因为
        /// 「先 start 再 run」要能在另一个进程里按名字找回同一张桌面。
        /// </summary>
        public static IntPtr CreateNamedDesktop(string name, out string error)
        {
            error = "";
            IntPtr h = CreateDesktopW(name, null, IntPtr.Zero, 0, GENERIC_ALL_DESKTOP, IntPtr.Zero);
            if (h == IntPtr.Zero)
            {
                error = "CreateDesktop failed err=" + Marshal.GetLastWin32Error();
            }
            return h;
        }

        /// <summary>
        /// 建一个命名的、kill-on-close 的作业对象。名字就是跨进程的那把钥匙。
        ///
        /// kill-on-close 是这里的重点：stop 只需要 TerminateJobObject，或者干脆
        /// 让最后一个句柄关掉，整棵树就一起走，不需要挨个杀 pid。
        /// </summary>
        public static IntPtr MakeNamedJob(string name, out string error)
        {
            error = "";
            IntPtr job = CreateJobObjectW(IntPtr.Zero, name);
            if (job == IntPtr.Zero)
            {
                error = "CreateJobObject failed err=" + Marshal.GetLastWin32Error();
                return IntPtr.Zero;
            }
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr p = Marshal.AllocHGlobal(len);
            try
            {
                Marshal.StructureToPtr(info, p, false);
                if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, p, len))
                {
                    error = "SetInformationJobObject failed err=" + Marshal.GetLastWin32Error();
                }
            }
            finally { Marshal.FreeHGlobal(p); }
            return job;
        }

        /// <summary>
        /// 在某张已经存在的桌面上起一个进程，并把它塞进指定的作业对象。
        ///
        /// 与 Start() 的差别：Start() 自己建桌面、自己建作业，因此只能「一次一张」；
        /// 这里两者都按名字复用，所以第二次、第三次调用都落进同一张桌面同一棵树。
        /// </summary>
        public static int StartOnDesktop(string app, string cmdLine, string workDir,
            string desktopName, string jobName, out string error)
        {
            error = "";

            // 先确认桌面真的还在。桌面在最后一个句柄关闭时销毁；holder 已退出时
            // 这里会打不开——那时报「桌面不存在」比 CreateProcess 失败再说清楚。
            IntPtr hDesk = Native.OpenDesktopW(desktopName, 0, false, DESKTOP_READOBJECTS);
            if (hDesk == IntPtr.Zero)
            {
                error = "desktop " + desktopName + " is gone (err=" + Marshal.GetLastWin32Error()
                      + "). It is destroyed when its last holder exits; start a new one.";
                return 0;
            }

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.lpDesktop = desktopName;
            // 目标拿不到我们的 stdio：调用方靠解析 JSON 行来返回，一个长寿子进程
            // 握着 pipe 会让它一直等下去（Launch.cs 里记过这条实测）。
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = IntPtr.Zero;
            si.hStdOutput = IntPtr.Zero;
            si.hStdError = IntPtr.Zero;

            PROCESS_INFORMATION pi;
            bool ok = CreateProcessW(app, cmdLine, IntPtr.Zero, IntPtr.Zero, false,
                CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED | DETACHED_PROCESS,
                IntPtr.Zero, workDir, ref si, out pi);
            if (!ok)
            {
                int err = Marshal.GetLastWin32Error();
                error = "CreateProcess failed err=" + err;
                CloseDesktop(hDesk);
                return 0;
            }

            // 作业按名字打开。它必须已经存在——由 holder 创建并持有。
            //
            // 打开失败就是真的失败，不要去「顺手建一个」：这里新建出来的作业没有别人
            // 持有，本函数返回前必然关闭句柄，于是 kill-on-close 立刻把刚 assign 进去
            // 的进程杀掉。实测过两次，返回体里 stillRunning=false 却看不出原因。
            IntPtr job = OpenJobObjectW(JOB_ACCESS_ASSIGN, false, jobName);
            if (job == IntPtr.Zero)
            {
                error = "job " + jobName + " is not there (err=" + Marshal.GetLastWin32Error()
                      + "); its holder must be alive — the session is broken, start a new one";
                CloseDesktop(hDesk);
                return 0;
            }

            bool assigned = false;
            int assignErr = 0;
            if (job != IntPtr.Zero)
            {
                assigned = AssignProcessToJobObject(job, pi.hProcess);
                if (!assigned) assignErr = Marshal.GetLastWin32Error();
            }

            ResumeThread(pi.hThread);
            int pid = pi.dwProcessId;
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            CloseDesktop(hDesk);
            if (job != IntPtr.Zero) CloseHandle(job);

            // 没塞进作业不算致命：目标照样跑在正确桌面上，只是 stop 时要靠枚举
            // 窗口补刀。如实写进返回体，不要假装它被管住了。
            if (!assigned)
            {
                error = "process started but could not be assigned to job " + jobName
                      + " (err=" + assignErr
                      + "); stop will have to find it by window";
            }
            return pid;
        }

        /// <summary>这棵作业树里还剩几个进程。作业已经不在了返回 -1。</summary>
        public static int JobProcesses(string jobName)
        {
            IntPtr job = OpenJobObjectW(JOB_ACCESS_QUERY, false, jobName);
            if (job == IntPtr.Zero) return -1;
            try { return JobProcessCount(job); }
            finally { CloseHandle(job); }
        }

        /// <summary>按名字终止整棵作业树。</summary>
        public static bool TerminateJob(string jobName, out int killed)
        {
            killed = 0;
            IntPtr job = OpenJobObjectW(JOB_ACCESS_KILL, false, jobName);
            if (job == IntPtr.Zero) return false;
            try
            {
                killed = JobProcessCount(job);
                TerminateJobObject(job, 1);
                return true;
            }
            finally { CloseHandle(job); }
        }

        /// <summary>
        /// 某张桌面上所有窗口的 pid（去重）。
        ///
        /// 这是 stop 的第二道网：目标可能没进作业，也可能是目标自己 spawn 的孙进程
        /// 在作业之外。按桌面枚举窗口能捞到它们——因为窗口按桌面归属，而这张桌面上
        /// 除了我们的东西不会有别人。
        /// </summary>
        public static List<int> PidsOnDesktop(string desktopName)
        {
            List<int> pids = new List<int>();
            IntPtr hDesk = Native.OpenDesktopW(desktopName, 0, false, DESKTOP_READOBJECTS);
            if (hDesk == IntPtr.Zero) return pids;
            try
            {
                Native.EnumDesktopWindows(hDesk, delegate(IntPtr hwnd, IntPtr p)
                {
                    if (!IsWindow(hwnd)) return true;
                    int pid;
                    GetWindowThreadProcessId(hwnd, out pid);
                    if (pid > 0 && !pids.Contains(pid)) pids.Add(pid);
                    return true;
                }, IntPtr.Zero);
            }
            finally { CloseDesktop(hDesk); }
            return pids;
        }

        /// <summary>
        /// holder 那一侧：握着桌面句柄与作业句柄，直到状态文件被删。
        ///
        /// 为什么必须连作业句柄一起攥着：作业是 kill-on-close 的，最后一个句柄关掉
        /// 整棵树就被杀。run 起完目标必然关掉自己那份，如果此时没有别人也持有一份，
        /// 目标会在 ResumeThread 之后立刻死——实测过一次，现象是 stillRunning=false
        /// 而 jobWarning 为空，看着像「目标自己跑完了」，其实是句柄在自己手里收的尸。
        ///
        /// 用状态文件当信号而不是事件句柄：文件名就是句柄，谁都能删，不需要跨进程
        /// 传内核对象。stop 删文件，holder 300ms 内发现并放手，桌面与整棵树随之消失。
        /// </summary>
        public static int HoldDesktopUntilStateGone(string desktop, string jobName)
        {
            IntPtr hDesk = Native.OpenDesktopW(desktop, 0, false, DESKTOP_READOBJECTS);
            if (hDesk == IntPtr.Zero) return 3;

            // 作业由 holder 亲手创建并一直持有，这是整套东西能立起来的那一根桩子。
            //
            // 不能让 run 去建：作业是 kill-on-close 的，run 建完 assign 完必然要关掉
            // 自己那份句柄，如果那一刻没有第二个持有者，作业当场销毁、整棵树跟着被
            // 杀。实测过两次，现象都是 stillRunning=false、jobWarning 为空、list 里
            // jobProcesses=-1 —— 作业已经不在了，看着却像「目标自己跑完了」。
            //
            // 所以顺序反过来：holder 先建好作业并一直攥着，run 只按名字打开现有的。
            IntPtr job = IntPtr.Zero;
            if (!string.IsNullOrEmpty(jobName))
            {
                string jerr;
                job = MakeNamedJob(jobName, out jerr);
                if (job == IntPtr.Zero)
                {
                    job = OpenJobObjectW(JOB_ACCESS_QUERY, false, jobName);
                }
            }
            try
            {
                string state = DeskStore.StatePath(desktop);

                // 开头给一个宽限期，不立刻要求状态文件存在。
                //
                // 正常情况下文件一定先在（start 先落盘再起 holder）。但把「不在就退」
                // 写在第一毫秒，等于让这个进程的正确性完全依赖父进程的写文件时序。
                for (int i = 0; i < 40; i++)   // ~2s
                {
                    if (File.Exists(state)) break;
                    Thread.Sleep(50);
                }
                if (!File.Exists(state)) return 0;

                // 上限一天：防的是状态文件被误删后这个进程永远占着桌面不放。
                DateTime deadline = DateTime.UtcNow.AddHours(24);
                while (DateTime.UtcNow < deadline)
                {
                    if (!File.Exists(state)) break;
                    Thread.Sleep(300);
                }
                return 0;
            }
            finally
            {
                if (job != IntPtr.Zero) CloseHandle(job);
                Native.CloseDesktop(hDesk);
            }
        }

        /// <summary>起一个 holder 子进程，它只握着桌面句柄不放。</summary>
        public static int StartHolder(string desktop, string jobName, out string error)
        {
            error = "";
            string self = Process.GetCurrentProcess().MainModule.FileName;
            StringBuilder cmd = new StringBuilder();
            cmd.Append(Program.QuoteArg(self)).Append(" holddesk ").Append(Program.QuoteArg(desktop))
               .Append(' ').Append(Program.QuoteArg(jobName ?? ""));

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            // 刻意的：holder 不建任何窗口，留在用户桌面即可，别去占着私密桌面。
            si.lpDesktop = InputDesktopName();
            if (string.IsNullOrEmpty(si.lpDesktop)) si.lpDesktop = "Default";
            // 爬出我们的 stdio，否则调用方会一直等这个长寿子进程关 pipe。
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = IntPtr.Zero;
            si.hStdOutput = IntPtr.Zero;
            si.hStdError = IntPtr.Zero;

            PROCESS_INFORMATION pi;
            bool ok = CreateProcessW(self, cmd.ToString(), IntPtr.Zero, IntPtr.Zero, false,
                CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | DETACHED_PROCESS,
                IntPtr.Zero, null, ref si, out pi);
            if (!ok)
            {
                int err = Marshal.GetLastWin32Error();
                error = "could not start the desktop holder: err=" + err;
                return 0;
            }
            int pid = pi.dwProcessId;
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            return pid;
        }
    }

    internal static partial class Program
    {
        /// <summary>
        /// start &lt;label&gt; —— 建一张能跨调用复用的桌面。
        ///
        /// 建完什么都不起：这是「准备一个环境」，起东西是 run 的事。这样调用方可以
        /// 先建、再按需塞程序，而不是一开始就得想好要跑什么。
        /// </summary>
        private static int DesktopStart(List<string> args)
        {
            string label = args.Count > 1 && !args[1].StartsWith("--", StringComparison.Ordinal) ? args[1] : "";

            // 先数一下现有桌面，好让返回体证明「只多了一张」。
            int desktopsBefore = Native.DesktopNames().Count;
            List<Native.WinEntry> before = Native.SnapshotVisible();
            IntPtr fgBefore = Native.GetForegroundWindow();
            int fgBeforePid = Native.PidOf(fgBefore);

            string name = "SCDesk_" + Process.GetCurrentProcess().Id + "_"
                        + DateTime.UtcNow.Ticks.ToString(CultureInfo.InvariantCulture);
            string err;
            IntPtr hDesk = Launcher.CreateNamedDesktop(name, out err);
            if (hDesk == IntPtr.Zero)
            {
                Json e = new Json();
                e.Bool("ok", false).Str("error", err);
                Emit(e);
                return 4;
            }

            string jobName = "SCJob_" + name;

            DeskStore.Session s = new DeskStore.Session();
            s.Desktop = name;
            s.JobName = jobName;
            s.CreatedUtc = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
            s.Label = label;

            // 状态文件必须先落盘，再起 holder。
            //
            // 反过来写会必错：holder 一启动就先看状态文件在不在（不在就表示该收工了），
            // 而我们如果还在建对象、还没写文件，它看到的是一个「已经不存在的会话」，
            // 当场退出。实测过一次：holder 起来就死，我们随后关掉自己的句柄，桌面跟着
            // 消失，而返回体里 desktopReady=false 看起来只像「还没准备好」。
            DeskStore.Save(s);

            int holderPid = Launcher.StartHolder(name, jobName, out err);
            s.HolderPid = holderPid;
            DeskStore.Save(s);

            // 等 holder 自己把桌面句柄打开，然后才放手。
            //
            // 桌面在最后一个句柄关闭时销毁，所以交接顺序必须是「holder 先拿到、我们再
            // 放」。判据不能只看 holder 进程还在（它可能刚起来还没打开桌面），用
            // 「我们关掉自己的句柄之后桌面还在」来证明 —— 那时能撑着它的只可能是
            // holder。
            for (int i = 0; i < 40; i++)
            {
                if (!Launcher.IsProcessAlive(holderPid)) break;
                Thread.Sleep(50);
                if (i >= 6) break;   // ~300ms 足够它 OpenDesktopW
            }

            Native.CloseDesktop(hDesk);

            // 等 holder 就位，判据是「桌面还在」且「作业已经建好」。
            //
            // 桌面还在证明 holder 打开了桌面句柄（我们自己的已经关了）；作业在证明
            // 它已经把那根桩子立起来——没有这一条，随后 run 打开作业会失败，或者更糟，
            // 在 run 里新建一个没人持有的作业、返回前杀掉自己刚起的目标。
            bool ready = false;
            for (int i = 0; i < 60; i++)   // ~3s
            {
                if (Native.DesktopNames().Contains(name)
                    && Launcher.JobProcesses(jobName) >= 0) { ready = true; break; }
                Thread.Sleep(50);
            }

            List<Native.WinEntry> after = Native.SnapshotVisible();
            IntPtr fgAfter = Native.GetForegroundWindow();
            int fgAfterPid = Native.PidOf(fgAfter);
            // start 只建桌面、不起进程，所以「我方新增窗口」应当恒为 0。这里同样
            // 不用前后相减：别人家窗口的开关会污染计数，而这一格是要当硬指标看的。
            int oursAdded = 0;
            HashSet<long> beforeIds = new HashSet<long>();
            foreach (Native.WinEntry b in before) beforeIds.Add(b.Hwnd.ToInt64());
            foreach (Native.WinEntry e in after)
            {
                if (beforeIds.Contains(e.Hwnd.ToInt64())) continue;
                if (IsOurs(e.Pid, 0)) oursAdded++;
            }
            bool stole = IsOurs(fgAfterPid, 0);

            Json j = new Json();
            j.Bool("ok", true)
             .Str("desktop", name)
             .Str("jobName", jobName)
             .Int("holderPid", holderPid)
             .Str("label", label)
             .Bool("desktopReady", ready)
             .Str("holderError", err)
             .Str("statePath", DeskStore.StatePath(name))
             .Int("desktopsBefore", desktopsBefore)
             .Int("desktopsAfter", Native.DesktopNames().Count)
             .Int("windowsBefore", before.Count)
             .Int("windowsAfter", after.Count)
             .Int("addedOnScreen", oursAdded)
             .Int("fgBeforePid", fgBeforePid)
             .Str("fgBeforeName", Native.ProcName(fgBeforePid))
             .Int("fgAfterPid", fgAfterPid)
             .Str("fgAfterName", Native.ProcName(fgAfterPid))
             .Bool("stoleForeground", stole)
             .Str("inputDesktop", Launcher.InputDesktopName())
             .Str("verdict", (oursAdded == 0 && fgAfterPid == fgBeforePid && !stole)
                ? ("桌面已就绪，用户桌面新增我方窗口 0 个，前台未变（"
                   + Native.ProcName(fgAfterPid) + "）")
                : ("用户桌面有变化：新增我方窗口 " + oursAdded
                   + "，前台 " + Native.ProcName(fgBeforePid) + "→" + Native.ProcName(fgAfterPid)));
            Emit(j);
            return 0;
        }

        /// <summary>
        /// run &lt;desktop&gt; &lt;exe&gt; &lt;workdir&gt; [--] [args...]
        ///
        /// 在已经存在的桌面上起一个进程，并塞进同一个作业树。
        /// </summary>
        private static int DesktopRun(List<string> args)
        {
            if (args.Count < 4)
            {
                Console.Error.WriteLine("usage: agent run <desktop> <exe> <workdir> [--] [args...]");
                return 2;
            }
            string desktop = args[1];
            string exe = args[2];
            string workDir = args[3];

            int i = 4;
            for (; i < args.Count; i++)
            {
                if (args[i] == "--") { i++; break; }
                if (args[i].StartsWith("--", StringComparison.Ordinal)) continue;
                break;
            }
            List<string> target = new List<string>();
            for (; i < args.Count; i++) target.Add(args[i]);

            DeskStore.Session s = DeskStore.Load(desktop);
            if (s == null)
            {
                Json e = new Json();
                e.Bool("ok", false).Str("error", "no such desktop session: " + desktop
                      + " (create one with `start`)");
                Emit(e);
                return 4;
            }

            StringBuilder cmd = new StringBuilder();
            cmd.Append(Quote(exe));
            foreach (string t in target) cmd.Append(' ').Append(Quote(t));

            List<Native.WinEntry> before = Native.SnapshotVisible();
            IntPtr fgBefore = Native.GetForegroundWindow();
            int fgBeforePid = Native.PidOf(fgBefore);

            string err;
            int pid = Launcher.StartOnDesktop(exe, cmd.ToString(), workDir, s.Desktop, s.JobName, out err);
            if (pid == 0)
            {
                Json e = new Json();
                e.Bool("ok", false).Str("error", err).Str("commandLine", cmd.ToString()).Str("desktop", s.Desktop);
                Emit(e);
                return 4;
            }

            // 给目标一点时间画窗口，然后照 launch 那套口径自检。
            //
            // 采样而不是「前后相减」：用户桌面上随时有别人的窗口自己开自己关（实测
            // 过输入法弹窗、微信切换），相减会把它们算到我们头上。只数「新增的、且
            // 父链追到我们 pid」的窗口，才是真的我方新增。
            List<Native.WinEntry> after = new List<Native.WinEntry>();
            List<Native.WinEntry> ours = new List<Native.WinEntry>();
            bool stole = false;
            int fgAfterPid = fgBeforePid;
            for (int round = 0; round < 14; round++)
            {
                Thread.Sleep(100);
                after = Native.SnapshotVisible();
                ours = new List<Native.WinEntry>();
                HashSet<long> beforeIds = new HashSet<long>();
                foreach (Native.WinEntry b in before) beforeIds.Add(b.Hwnd.ToInt64());
                foreach (Native.WinEntry e in after)
                {
                    if (beforeIds.Contains(e.Hwnd.ToInt64())) continue;
                    if (!IsOurs(e.Pid, pid)) continue;
                    ours.Add(e);
                }
                IntPtr fg = Native.GetForegroundWindow();
                int fgpid = Native.PidOf(fg);
                if (IsOurs(fgpid, pid)) { stole = true; fgAfterPid = fgpid; }
            }
            IntPtr fgAfter = Native.GetForegroundWindow();
            fgAfterPid = Native.PidOf(fgAfter);
            if (IsOurs(fgAfterPid, pid)) stole = true;
            bool alive = Launcher.IsProcessAlive(pid);

            Json j = new Json();
            j.Bool("ok", true)
             .Int("pid", pid)
             .Str("desktop", s.Desktop)
             .Str("jobName", s.JobName)
             .Str("exe", exe)
             .Str("commandLine", cmd.ToString())
             .Str("jobWarning", err)
             .Int("windowsBefore", before.Count)
             .Int("windowsAfter", after.Count)
             .Int("addedOnScreen", ours.Count)
             .Raw("addedWindows", WinArray(ours))
             .Int("fgBeforePid", fgBeforePid)
             .Str("fgBeforeName", Native.ProcName(fgBeforePid))
             .Int("fgAfterPid", fgAfterPid)
             .Str("fgAfterName", Native.ProcName(fgAfterPid))
             .Bool("stoleForeground", stole)
             .Bool("stillRunning", alive)
             .Str("verdict", stole
                ? ("我方抢了前台：" + Native.ProcName(fgAfterPid) + "(" + fgAfterPid + ")，应立即 stop")
                : (alive
                   ? ("目标在私密桌面 " + s.Desktop + " 上运行；用户桌面新增我方窗口 "
                      + ours.Count + " 个，前台未变（" + Native.ProcName(fgAfterPid) + "）")
                   : ("目标已退出（可能自己跑完了）；用户桌面新增我方窗口 " + ours.Count
                      + " 个，前台未变（" + Native.ProcName(fgAfterPid) + "）")));
            Emit(j);
            return 0;
        }

        /// <summary>
        /// stop &lt;desktop&gt; —— 收掉这张桌面上的一切，然后销毁桌面。
        ///
        /// 三道网，缺一条就可能有残留：
        ///   1. TerminateJobObject 收作业树（正常路径）
        ///   2. 按桌面枚举窗口补刀（目标没进作业、或孙进程跑出了作业）
        ///   3. 删状态文件让 holder 放手（否则桌面永远在）
        /// </summary>
        private static int DesktopStop(List<string> args)
        {
            if (args.Count < 2)
            {
                Console.Error.WriteLine("usage: agent stop <desktop>");
                return 2;
            }
            string desktop = args[1];

            DeskStore.Session s = DeskStore.Load(desktop);
            string jobName = s != null ? s.JobName : "";
            int holderPid = s != null ? s.HolderPid : 0;

            int killed = 0;
            bool jobHit = false;
            if (!string.IsNullOrEmpty(jobName))
            {
                jobHit = Launcher.TerminateJob(jobName, out killed);
            }

            // 第二道网：这张桌面上有窗口的进程。作业收不掉的（没 assign 成功、
            // 或孙进程自己跑出作业）只能靠这个。
            List<int> extra = new List<int>();
            foreach (int pid in Launcher.PidsOnDesktop(desktop))
            {
                if (pid != holderPid && Launcher.IsProcessAlive(pid)) extra.Add(pid);
            }
            foreach (int pid in extra)
            {
                try { Process.GetProcessById(pid).Kill(); }
                catch { }
            }

            // 第三道：让 holder 放手，桌面随之销毁。
            DeskStore.Remove(desktop);

            // 等桌面真的消失，别在它还在的时候就报成功。
            bool gone = false;
            for (int i = 0; i < 30; i++)
            {
                Thread.Sleep(150);
                if (!Native.DesktopNames().Contains(desktop)) { gone = true; break; }
            }

            Json j = new Json();
            j.Bool("ok", true)
             .Str("desktop", desktop)
             .Str("jobName", jobName)
             .Bool("jobTerminated", jobHit)
             .Int("jobProcessesKilled", killed)
             .Int("extraPidsKilled", extra.Count)
             .Raw("extraPids", PidArray(extra))
             .Bool("desktopGone", gone)
             .Str("note", gone
                ? "桌面已销毁，没有残留"
                : "状态文件已删，但桌面仍在（holder 可能还没退出，或还有进程挂着它）");
            Emit(j);
            return gone ? 0 : 1;
        }

        /// <summary>list —— 现在有哪些活着的桌面会话。</summary>
        private static int DesktopList()
        {
            List<DeskStore.Session> all = DeskStore.All();
            List<string> live = Native.DesktopNames();

            StringBuilder arr = new StringBuilder();
            int alive = 0;
            foreach (DeskStore.Session s in all)
            {
                bool present = live.Contains(s.Desktop);
                bool holderAlive = Launcher.IsProcessAlive(s.HolderPid);
                int procs = string.IsNullOrEmpty(s.JobName) ? -1 : Launcher.JobProcesses(s.JobName);
                if (present) alive++;

                if (arr.Length > 0) arr.Append(',');
                arr.Append("{\"desktop\":\"").Append(Json.Escape(s.Desktop)).Append('"')
                   .Append(",\"label\":\"").Append(Json.Escape(s.Label)).Append('"')
                   .Append(",\"jobName\":\"").Append(Json.Escape(s.JobName)).Append('"')
                   .Append(",\"holderPid\":").Append(s.HolderPid)
                   .Append(",\"holderAlive\":").Append(holderAlive ? "true" : "false")
                   .Append(",\"desktopExists\":").Append(present ? "true" : "false")
                   .Append(",\"jobProcesses\":").Append(procs)
                   .Append(",\"createdUtc\":\"").Append(Json.Escape(s.CreatedUtc)).Append("\"}");
            }

            Json j = new Json();
            j.Bool("ok", true)
             .Int("sessions", all.Count)
             .Int("alive", alive)
             .Str("root", DeskStore.Root)
             .Raw("desktops", "[" + arr.ToString() + "]");
            Emit(j);
            return 0;
        }

        private static string PidArray(List<int> pids)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append('[');
            for (int i = 0; i < pids.Count; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append(pids[i].ToString(CultureInfo.InvariantCulture));
            }
            sb.Append(']');
            return sb.ToString();
        }

        /// <summary>把窗口列表写成 JSON 数组，字段与 launch 那边保持一致。</summary>
        private static string WinArray(List<Native.WinEntry> wins)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append('[');
            for (int i = 0; i < wins.Count; i++)
            {
                if (i > 0) sb.Append(',');
                Native.WinEntry e = wins[i];
                sb.Append("{\"hwnd\":").Append(e.Hwnd.ToInt64().ToString(CultureInfo.InvariantCulture))
                  .Append(",\"pid\":").Append(e.Pid.ToString(CultureInfo.InvariantCulture))
                  .Append(",\"proc\":\"").Append(Json.Escape(Native.ProcName(e.Pid))).Append('"')
                  .Append(",\"title\":\"").Append(Json.Escape(e.Title)).Append('"')
                  .Append('}');
            }
            sb.Append(']');
            return sb.ToString();
        }

        /// <summary>
        /// 按 CommandLineToArgvW 的规则给参数加引号。
        ///
        /// 与 Program.Quote 同一套规则，但那一个是 private；复用它最省事的做法是把
        /// 这里做成薄封装而不是复制一份 —— 复制过之后两边会慢慢走偏，而这类引号
        /// 规则错一个字符就是「命令看起来跑起来了、其实参数全被截断」。
        /// </summary>
        internal static string QuoteArg(string s) { return Program.QuoteForCommandLine(s); }
    }
}
