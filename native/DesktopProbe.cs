// Experiment: can a GUI app be launched on a non-input desktop and still
// render a real frame that it can save to disk?
//
// This is the only known way to let an agent start a GUI program without the
// user ever seeing a window, because a window on a desktop that is not the
// input desktop is never composited by DWM and can never take the foreground.
//
// usage: DesktopProbe <exe> <workdir> <desktopName> <waitMs> [args...]

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace DesktopProbe
{
    internal static class Nat
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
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
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess, hThread;
            public int dwProcessId, dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateDesktopW(string name, string device, IntPtr devMode, int flags, uint access, IntPtr sa);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool CloseDesktop(IntPtr h);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr OpenInputDesktop(int flags, bool inherit, uint access);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool GetUserObjectInformationW(IntPtr h, int index, StringBuilder buf, int len, out int needed);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit,
            uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr h, uint ms);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetExitCodeProcess(IntPtr h, out uint code);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr h, uint code);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr h);

        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);

        public const int GENERIC_ALL_DESKTOP = 0x10000000;
        public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;

        public static string InputDesktopName()
        {
            IntPtr h = OpenInputDesktop(0, false, 0x0001); // DESKTOP_READOBJECTS
            if (h == IntPtr.Zero) return "?";
            try
            {
                StringBuilder sb = new StringBuilder(256);
                int need;
                if (!GetUserObjectInformationW(h, 2, sb, 512, out need)) return "?";
                return sb.ToString();
            }
            finally { CloseDesktop(h); }
        }

        public static string FgName()
        {
            IntPtr h = GetForegroundWindow();
            if (h == IntPtr.Zero) return "(none)";
            int pid;
            GetWindowThreadProcessId(h, out pid);
            StringBuilder sb = new StringBuilder(512);
            GetWindowTextW(h, sb, 512);
            return pid.ToString(CultureInfo.InvariantCulture) + ":" + sb.ToString();
        }
    }

    internal static class Program
    {
        private static int Main(string[] a)
        {
            try { return Run(a); }
            catch (Exception e)
            {
                try
                {
                    System.IO.File.WriteAllText(
                        System.IO.Path.Combine(System.IO.Path.GetTempPath(), "desktop-probe-crash.txt"),
                        e.GetType().FullName + "\n" + e.Message + "\n" + e.StackTrace);
                }
                catch { }
                return 9;
            }
        }

        private static int Run(string[] a)
        {
            try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
            if (a.Length < 4)
            {
                Console.Error.WriteLine("usage: DesktopProbe <exe> <workdir> <desktopName> <waitMs> [args...]");
                return 2;
            }
            string exe = a[0], wd = a[1], deskName = a[2];
            int waitMs = int.Parse(a[3], CultureInfo.InvariantCulture);
            List<string> tail = new List<string>();
            for (int i = 4; i < a.Length; i++) tail.Add(a[i]);

            Console.WriteLine("inputDesktop   = " + Nat.InputDesktopName());
            Console.WriteLine("fgBefore       = " + Nat.FgName());

            IntPtr hDesk = Nat.CreateDesktopW(deskName, null, IntPtr.Zero, 0,
                (uint)Nat.GENERIC_ALL_DESKTOP, IntPtr.Zero);
            if (hDesk == IntPtr.Zero)
            {
                Console.WriteLine("CreateDesktop FAILED err=" + Marshal.GetLastWin32Error());
                return 3;
            }
            Console.WriteLine("createdDesktop = " + deskName + " handle=" + hDesk);

            Nat.STARTUPINFO si = new Nat.STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(Nat.STARTUPINFO));
            si.lpDesktop = deskName;

            StringBuilder cmd = new StringBuilder();
            cmd.Append('"').Append(exe).Append('"');
            foreach (string t in tail) cmd.Append(' ').Append(t);

            Nat.PROCESS_INFORMATION pi;
            bool started = Nat.CreateProcessW(exe, cmd.ToString(), IntPtr.Zero, IntPtr.Zero, false,
                Nat.CREATE_UNICODE_ENVIRONMENT, IntPtr.Zero, wd, ref si, out pi);
            if (!started)
            {
                int err = Marshal.GetLastWin32Error();
                Console.WriteLine("CreateProcess FAILED err=" + err);
                Nat.CloseDesktop(hDesk);
                return 4;
            }
            Console.WriteLine("startedPid     = " + pi.dwProcessId);

            uint w = Nat.WaitForSingleObject(pi.hProcess, (uint)waitMs);
            uint code = 0;
            Nat.GetExitCodeProcess(pi.hProcess, out code);
            Console.WriteLine("waitResult     = " + w + " (258=TIMEOUT)");
            Console.WriteLine("exitCode       = " + code);
            Console.WriteLine("fgAfter        = " + Nat.FgName());

            if (w == 258)
            {
                Console.WriteLine("terminating    = 1");
                Nat.TerminateProcess(pi.hProcess, 1);
            }
            Nat.CloseHandle(pi.hThread);
            Nat.CloseHandle(pi.hProcess);
            Nat.CloseDesktop(hDesk);
            return 0;
        }
    }
}
