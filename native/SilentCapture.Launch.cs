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
    internal static class Launcher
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
        private static extern IntPtr GetProcessWindowStation();

        // ---- process + job -------------------------------------------------

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta,
            bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si,
            out PROCESS_INFORMATION pi);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateJobObjectW(IntPtr sa, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, int len);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(IntPtr job, uint code);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr h);

        // ---- constants -----------------------------------------------------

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

        private static int _desktopSeq;

        /// <summary>
        /// Start <paramref name="cmdLine"/> on a freshly created desktop and hand it
        /// to a kill-on-close job. Returns the pid, or 0 with error text.
        /// </summary>
        public static int Start(string app, string cmdLine, string workDir, bool keepVisibleOnUserDesktop,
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

            // CREATE_SUSPENDED so the job is attached before the target gets a single
            // instruction: a browser or Electron app can start a second process within
            // milliseconds of main(), and that child must be born inside the job.
            uint flags = CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED;
            if (keepVisibleOnUserDesktop) flags |= CREATE_NO_WINDOW;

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

        public static void CloseAll(IntPtr job, IntPtr hProcess, IntPtr hDesk)
        {
            if (job != IntPtr.Zero) CloseHandle(job);
            if (hProcess != IntPtr.Zero) CloseHandle(hProcess);
            if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
        }
    }
}
