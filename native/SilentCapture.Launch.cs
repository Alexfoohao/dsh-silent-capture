// SilentCapture.Agent.Launch - `launch` command for the silent-capture agent.
//
// WHY THIS FILE EXISTS
//   The plugin could already capture a window without stealing the foreground,
//   but it never managed *starting* a program. That is the gap the user hit: an
//   agent developing or verifying an application starts it over and over, and
//   every one of those launches puts a real window on the user's screen. The
//   capture step was silent; the launch step was not, and nobody was watching it.
//
//   Two mechanisms, both required, because they solve different halves:
//
//   1) A private window station desktop. CreateProcess with STARTUPINFO.lpDesktop
//      pointing at a desktop this process created means the target's windows are
//      never composited by DWM on the visible desktop: no pixel, no taskbar entry,
//      no Alt-Tab entry, and structurally no way to take the foreground - the
//      input desktop is a different desktop entirely. Measured on this machine:
//      a visible window program raised the desktop window count from 39 to 40 when
//      started normally, and 39 to 39 when started this way, with the foreground
//      holder unchanged in both before and after.
//
//   2) A job object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. Electron and Qt both
//      fork helper processes; killing the launcher leaves them orphaned, and an
//      orphaned Electron GPU process is exactly the thing that pops up later and
//      steals the foreground. Assigning the child to a job means the whole tree
//      dies when this helper exits or the job handle closes, with no taskkill
//      sweep and no reliance on tree-walking a pid that may already be gone.
//
// WHAT IT DELIBERATELY DOES NOT DO
//   No window moving, no alpha fading, no focus games. Those are the fingerprints
//   of capture; a launch that has to hide afterwards was already visible. The
//   only thing this does is make sure the window is on a desktop nobody is looking
//   at, from the first frame.

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace SilentCapture
{
    /// <summary>
    /// Starts a process on a private desktop inside a kill-on-close job, and can
    /// wait for it while reporting, in the same breath, whether the user's
    /// desktop changed at all.
    /// </summary>
    internal static partial class Launcher
    {
        // ---- desktop -------------------------------------------------------

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput, hStdOutput, hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess, hThread;
            public int dwProcessId, dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public int bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
            public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateDesktopW(string name, string device, IntPtr devMode,
            int flags, uint access, IntPtr sa);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool CloseDesktop(IntPtr h);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr OpenInputDesktop(int flags, bool inherit, uint access);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool CloseWindowStation(IntPtr h);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool GetUserObjectInformationW(IntPtr h, int index,
            StringBuilder buf, int len, out int needed);

        [DllImport("user32.dll", SetLastError = true)]
        internal static extern IntPtr GetProcessWindowStation();

        // ---- process + job -------------------------------------------------

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta,
            bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si,
            out PROCESS_INFORMATION pi);

        // CharSet.Unicode 不可省：没有它，带名字的作业会按 ANSI 解释，名字里每个
        // 宽字符被打成问号，于是每次 CreateJobObjectW 都建出一个「新」作业、
        // OpenJobObjectW 一个也打不开。症状是一整条链静默失效：holder 建了作业、
        // run 找不到它、list 里 jobProcesses=-1，却没有任何一步报错。
        // 与 OpenDesktopW 那个坑同类——名字类 API 漏 Unicode 一律表现为「查不到」。
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObjectW(IntPtr sa, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, int len);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(IntPtr job, uint code);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr h);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);

        // ---- constants -----------------------------------------------------

        private const uint HANDLE_FLAG_INHERIT = 0x00000001;
        private const int STARTF_USESTDHANDLES = 0x00000100;
        private const int GENERIC_ALL_DESKTOP = 0x10000000;
        private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        private const uint CREATE_SUSPENDED = 0x00000004;
        private const uint DETACHED_PROCESS = 0x00000008;
        private const uint CREATE_NO_WINDOW = 0x08000000;
        private const int JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        private const int JobObjectExtendedLimitInformation = 9;
        private const int JobObjectBasicAccountingInformation = 1;
        private const uint DESKTOP_READOBJECTS = 0x0001;
        private const uint WAIT_TIMEOUT = 258;

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool ResumeThread(IntPtr h);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr h, uint ms);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr h, out uint code);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info,
            int len, IntPtr ret);

        /// <summary>Name of the desktop the user is actually looking at.</summary>
        public static string InputDesktopName()
        {
            IntPtr h = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
            if (h == IntPtr.Zero) return "";
            try
            {
                StringBuilder sb = new StringBuilder(256);
                int need;
                if (!GetUserObjectInformationW(h, 2, sb, 512, out need)) return "";
                return sb.ToString();
            }
            finally { CloseDesktop(h); }
        }

        // The desktop THIS process is bound to.
        //
        // Needed because a process started on a private desktop has no other way to
        // learn its own name: OpenInputDesktop answers "Default" (the user's desktop),
        // which is the wrong answer and makes every finder look at the wrong place.
        // GetThreadDesktop on the calling thread returns the desktop that thread is
        // attached to, which is what a child inherits and what its windows live on.
        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr GetThreadDesktop(int threadId);

        [DllImport("kernel32.dll")]
        private static extern int GetCurrentThreadId();

        /// <summary>Name of the desktop this process is bound to (not the user's).</summary>
        public static string MyDesktopName()
        {
            IntPtr h = GetThreadDesktop(GetCurrentThreadId());
            if (h == IntPtr.Zero) return "";
            try
            {
                StringBuilder sb = new StringBuilder(256);
                int need;
                if (!GetUserObjectInformationW(h, 2, sb, 512, out need)) return "";
                return sb.ToString();
            }
            finally { /* GetThreadDesktop returns a handle we must not close */ }
        }

        private static int _desktopSeq;

        /// <summary>
        /// Start <paramref name="cmdLine"/> on a freshly created desktop and hand it
        /// to a kill-on-close job. Returns the pid, or 0 with error text.
        /// </summary>
        public static int Start(string app, string cmdLine, string workDir, bool keepVisibleOnUserDesktop,
            out string desktopName, out string error, out IntPtr job, out IntPtr hProcess, out IntPtr hDesk)
        {
            return Start(app, cmdLine, workDir, keepVisibleOnUserDesktop, false,
                out desktopName, out error, out job, out hProcess, out hDesk);
        }

        /// <summary>
        /// As above, but <paramref name="detachStdio"/> gives the target no console and no
        /// inherited stdio handles.
        ///
        /// This is required for a keepAlive launch, not cosmetic: the caller reads our
        /// stdout through a pipe, and a long-lived child holding the write end keeps that
        /// pipe open, so the caller waits for the child instead of returning. Measured
        /// with a 5 s target: the call blocked the full 5 s and then reported a dead
        /// process, because by the time it returned the target had already finished.
        /// </summary>
        public static int Start(string app, string cmdLine, string workDir, bool keepVisibleOnUserDesktop,
            bool detachStdio,
            out string desktopName, out string error, out IntPtr job, out IntPtr hProcess, out IntPtr hDesk)
        {
            desktopName = "";
            error = "";
            job = IntPtr.Zero;
            hProcess = IntPtr.Zero;
            hDesk = IntPtr.Zero;

            if (!keepVisibleOnUserDesktop)
            {
                // Unique per launch: two captures running at once must not share a
                // desktop, or one closing the desktop would tear down the other's window.
                string name = "SCDesk_" + Process.GetCurrentProcess().Id + "_"
                            + Interlocked.Increment(ref _desktopSeq) + "_"
                            + DateTime.UtcNow.Ticks.ToString(CultureInfo.InvariantCulture);
                hDesk = CreateDesktopW(name, null, IntPtr.Zero, 0, GENERIC_ALL_DESKTOP, IntPtr.Zero);
                if (hDesk == IntPtr.Zero)
                {
                    error = "CreateDesktop failed err=" + Marshal.GetLastWin32Error();
                    return 0;
                }
                desktopName = name;
            }
            else
            {
                // Reverse-verification mode: launch on the user's own desktop on purpose,
                // so the self-check has something real to catch.
                desktopName = InputDesktopName();
                if (string.IsNullOrEmpty(desktopName)) desktopName = "Default";
            }

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.lpDesktop = desktopName;

            // See the doc comment: without this the caller cannot return while the target
            // is alive, because the target holds its stdout pipe open.
            if (detachStdio)
            {
                si.dwFlags = STARTF_USESTDHANDLES;
                si.hStdInput = IntPtr.Zero;
                si.hStdOutput = IntPtr.Zero;
                si.hStdError = IntPtr.Zero;
            }

            // CREATE_SUSPENDED so the job is attached before the target gets a single
            // instruction: a browser or Electron app can start a second process within
            // milliseconds of main(), and that child must be born inside the job.
            uint flags = CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED;
            if (keepVisibleOnUserDesktop) flags |= CREATE_NO_WINDOW;
            if (detachStdio) flags |= DETACHED_PROCESS;

            PROCESS_INFORMATION pi;
            bool ok = CreateProcessW(app, cmdLine, IntPtr.Zero, IntPtr.Zero, false,
                flags, IntPtr.Zero, workDir, ref si, out pi);
            if (!ok)
            {
                int err = Marshal.GetLastWin32Error();
                error = "CreateProcess failed err=" + err + " (" + new Win32Exception(err).Message + ")";
                if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
                return 0;
            }

            job = CreateJobObjectW(IntPtr.Zero, null);
            if (job != IntPtr.Zero)
            {
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr p = Marshal.AllocHGlobal(len);
                try
                {
                    Marshal.StructureToPtr(info, p, false);
                    SetInformationJobObject(job, JobObjectExtendedLimitInformation, p, len);
                }
                finally { Marshal.FreeHGlobal(p); }
                AssignProcessToJobObject(job, pi.hProcess);
            }

            ResumeThread(pi.hThread);
            CloseHandle(pi.hThread);

            // The desktop handle deliberately stays open for the whole run. Closing it
            // right after CreateProcess looks tidy and is wrong: the child is still
            // initialising, and tearing the desktop out from under it fails with
            // ERROR_DLL_INIT_FAILED (0xC0000142) at 0 ms - the process dies before it
            // ever draws a frame. Measured: closing here => exit -1073741502; holding
            // the handle until the run ends => the target runs normally and the user's
            // desktop window count stays identical.
            hProcess = pi.hProcess;
            return pi.dwProcessId;
        }

        /// <summary>Live process count in the job; 0 when the job handle is gone.</summary>
        public static int JobProcessCount(IntPtr job)
        {
            if (job == IntPtr.Zero) return 0;
            int len = 48;
            IntPtr p = Marshal.AllocHGlobal(len);
            try
            {
                if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, p, len, IntPtr.Zero)) return 0;
                // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION:
                // int64 TotalUserTime, int64 TotalKernelTime, int64 ThisPeriodTotalUserTime,
                // int64 ThisPeriodTotalKernelTime, uint TotalPageFaultCount, uint TotalProcesses,
                // uint ActiveProcesses, uint TotalTerminatedProcesses
                int offset = 8 * 4; // four int64 fields
                return Marshal.ReadInt32(p, offset + 4);
            }
            finally { Marshal.FreeHGlobal(p); }
        }

        /// <summary>
        /// Wait for the launched tree to exit, but never longer than <paramref name="maxMs"/>.
        /// Returns the main process exit code, or -1 on timeout.
        /// </summary>
        public static int WaitExit(IntPtr hProcess, int maxMs, out bool timedOut)
        {
            timedOut = false;
            if (hProcess == IntPtr.Zero) return -1;
            uint w = WaitForSingleObject(hProcess, (uint)maxMs);
            if (w == WAIT_TIMEOUT) { timedOut = true; return -1; }
            uint code = 0;
            GetExitCodeProcess(hProcess, out code);
            return (int)code;
        }

        public static void KillTree(IntPtr job)
        {
            if (job != IntPtr.Zero) TerminateJobObject(job, 1);
        }

        /// <summary>
        /// Is <paramref name="pid"/> still running? Used to report the truth about
        /// keepAlive instead of asserting success: a short-lived target can exit on its
        /// own before this is asked.
        /// </summary>
        public static bool IsProcessAlive(int pid)
        {
            if (pid <= 0) return false;
            try
            {
                Process p = Process.GetProcessById(pid);
                return !p.HasExited;
            }
            catch (ArgumentException) { return false; }
            catch (InvalidOperationException) { return false; }
        }

        /// <summary>
        /// Close everything this run opened. Closing the job is what kills the tree,
        /// through JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE - so this is the normal path and
        /// the reason a launch used to die the moment the call returned.
        /// </summary>
        public static void CloseAll(IntPtr job, IntPtr hProcess, IntPtr hDesk)
        {
            if (job != IntPtr.Zero) CloseHandle(job);
            if (hProcess != IntPtr.Zero) CloseHandle(hProcess);
            if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
        }

        /// <summary>
        /// Hand the job and desktop handles to a detached process that holds them until
        /// the target tree exits, then closes them itself.
        ///
        /// This exists because closing the handles is how the run gets torn down, and a
        /// caller who wants "start it and keep working" must not keep them: a job with
        /// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE dies when its last handle closes, and a
        /// desktop dies with its last handle too. Measured before this existed: a child
        /// appending to a file every 200 ms stopped at exactly waitMs every time, which
        /// made "start a dev server, then screenshot it" impossible.
        ///
        /// The holder waits on the root process, so it does not leak: when the target
        /// exits the holder closes both handles and exits itself. If this process dies
        /// unexpectedly the holder still notices the root pid go away.
        /// </summary>
        public static bool DetachToHolder(int rootPid, IntPtr job, IntPtr hDesk, out string error)
        {
            error = "";

            // Handles are not inherited unless they are marked inheritable. Without this
            // the holder would receive two meaningless integers and stop protecting
            // anything - and the target would keep running only by accident.
            if (job != IntPtr.Zero && !SetHandleInformation(job, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))
            {
                int err = Marshal.GetLastWin32Error();
                error = "could not make the job handle inheritable: err=" + err;
                return false;
            }
            if (hDesk != IntPtr.Zero && !SetHandleInformation(hDesk, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))
            {
                int err = Marshal.GetLastWin32Error();
                error = "could not make the desktop handle inheritable: err=" + err;
                return false;
            }

            string self = Process.GetCurrentProcess().MainModule.FileName;
            string cmd = "\"" + self + "\" hold " + rootPid.ToString(CultureInfo.InvariantCulture)
                       + " " + job.ToInt64().ToString(CultureInfo.InvariantCulture)
                       + " " + hDesk.ToInt64().ToString(CultureInfo.InvariantCulture);

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            // Deliberately the input desktop: the holder never creates a window. It only
            // waits on a handle, so it must not sit on the private desktop keeping it alive.
            si.lpDesktop = InputDesktopName();
            if (string.IsNullOrEmpty(si.lpDesktop)) si.lpDesktop = "Default";

            // Climb out of our stdio. The caller reads our stdout through a pipe, and a
            // child that inherits those handles keeps the pipe open for as long as it
            // lives - so the caller blocks until the target exits instead of returning.
            // Measured: without this the call sat for the full 5 s target lifetime.
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = IntPtr.Zero;
            si.hStdOutput = IntPtr.Zero;
            si.hStdError = IntPtr.Zero;

            PROCESS_INFORMATION pi;
            // CREATE_NO_WINDOW: no console flash. DETACHED_PROCESS: no console at all, and
            // no inherited console handles even if the stdio fields are ignored.
            // CREATE_BREAKAWAY_FROM_JOB would be wrong here - the holder must survive this
            // process, and it is not in our job unless an outer launcher put it there, in
            // which case breakaway would only fail.
            bool ok = CreateProcessW(self, cmd, IntPtr.Zero, IntPtr.Zero, true,
                CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | DETACHED_PROCESS,
                IntPtr.Zero, null, ref si, out pi);
            if (!ok)
            {
                int err = Marshal.GetLastWin32Error();
                error = "could not start the handle holder: err=" + err + " (" + new Win32Exception(err).Message + ")";
                return false;
            }
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            return true;
        }

        /// <summary>
        /// The holder side: wait for <paramref name="rootPid"/> to exit, then close the
        /// inherited handles. Runs as its own process so the handles outlive the caller.
        /// </summary>
        public static int Hold(int rootPid, IntPtr job, IntPtr hDesk)
        {
            try
            {
                Process p = Process.GetProcessById(rootPid);
                p.WaitForExit();
            }
            catch (ArgumentException)
            {
                // Already gone - that is the normal race when a short target exits first.
            }
            catch (Exception)
            {
                // Any other failure still falls through to the close below.
            }
            CloseAll(job, IntPtr.Zero, hDesk);
            return 0;
        }
    }
}
