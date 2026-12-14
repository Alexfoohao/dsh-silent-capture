// SilentCapture.Look.cs - 抓「已经跑在私密桌面上的东西」。
//
// 为什么单独一个文件：这个能力跟前面的前台/探针命令是两件事，放一起会让
// 1583 行那个文件更难读。Program 与 Native 已改成 partial，这里只补方法。
//
// 关键实测（2026-12-14，本机）：
//   从用户桌面（Default）用 OpenDesktopW 打开私密桌面之后，
//     - EnumDesktopWindows 能枚举出它上面的窗口，GetWindowRect 给正确矩形
//     - PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT=2) 能抓出真实画面
//   实测输出：640x420、distinctColors=282、非白 100%，标题栏与文字齐全。
//   所以「跨桌面句柄必失效、抓图进程必须进目标桌面」这个旧结论不成立 ——
//   抓图方留在用户桌面即可，它自己的窗口一个都不会出现。
//
//   另一个坑：OpenDesktopW 声明若漏掉 CharSet.Unicode，会以 ANSI 读那串
//   Unicode 名字，结果是 err=2（找不到），看起来像「桌面不存在」，
//   实际是编码错了。这里照 Native 里已有的声明用，别再写一个。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

namespace SilentCapture
{
    internal static partial class Native
    {
        // 抓图要用的三件套，前面的探针命令都没有。
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);

        [DllImport("user32.dll")]
        public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);

        [DllImport("user32.dll")]
        public static extern int GetWindowLongW(IntPtr hwnd, int index);

        [DllImport("user32.dll")]
        public static extern IntPtr GetParent(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern bool GetClientRect(IntPtr hwnd, out RECT r);

        [DllImport("user32.dll")]
        public static extern bool ClientToScreen(IntPtr hwnd, ref POINT p);

        [DllImport("user32.dll")]
        public static extern bool AdjustWindowRectEx(ref RECT r, int style, bool menu, int exStyle);


        [DllImport("user32.dll")]
        public static extern uint GetDpiForWindow(IntPtr hwnd);

        // DPI_AWARENESS_CONTEXT_* —— 只在量尺寸那一刻把线程切成 unaware，
        // 好让矩形坐标系与 PrintWindow 画的坐标系对齐。用完立刻切回去。
        [DllImport("user32.dll")]
        public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);

        // GW_* 常量：找根窗口用。
        public const uint GW_OWNER = 4;
        public const int GWL_STYLE = -16;
        public const int WS_CHILD = 0x40000000;
        public const int WS_POPUP = unchecked((int)0x80000000);
        public const int WS_CAPTION = 0x00C00000;
        public const int WS_VISIBLE = 0x10000000;


        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr GetProcessWindowStation();

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool EnumDesktopsW(IntPtr hWinsta, EnumProc proc, IntPtr param);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool CloseWindowStation(IntPtr h);

        /// <summary>
        /// 是不是「值得抓的那种窗口」。
        ///
        /// 私密桌面上除了目标自己的主窗，还有系统自己塞上去的杂项 —— 实测一次
        /// 私密桌面上列出来的三个窗口里，两个是 UAC 输入指示器（75x75、无标题、
        /// class 以 UAC 开头），只有第三个是真正的目标窗体（960x630、有标题）。
        /// 挑错窗口就会交出一张 75x75 的空图，而调用方以为目标就长这样。
        ///
        /// 判据只用心跳得住的东西：面积够大 + class 不是系统 overlay。
        /// 特别是**不要查 GWL_STYLE** —— 跨桌面读 style 会返回 0，于是每个窗口
        /// 都像「不可见」，候选全被否掉。实测踩过：960x630 的主窗被判成
        /// "none matched"，错误结论是「目标没窗口」。可见性交给
        /// SnapshotDesktop 里的 IsWindowVisible 判断，那里是可靠的。
        /// </summary>
        public static bool LooksLikeMainWindow(IntPtr hwnd, int w, int h, string cls)
        {
            if (hwnd == IntPtr.Zero) return false;
            if (w < 100 || h < 100) return false;        // 指示器/托盘点/小浮层
            if (!string.IsNullOrEmpty(cls))
            {
                if (cls.StartsWith("UAC", StringComparison.OrdinalIgnoreCase)) return false;
                if (cls.IndexOf("InputIndicator", StringComparison.OrdinalIgnoreCase) >= 0) return false;
                if (cls.IndexOf("Shell_TrayWnd", StringComparison.OrdinalIgnoreCase) >= 0) return false;
                if (cls.IndexOf("Progman", StringComparison.OrdinalIgnoreCase) >= 0) return false;
            }
            return true;
        }

        /// <summary>
        /// 当前窗口站里所有桌面的名字，输入桌面那张（Default）排在最前。
        ///
        /// 枚举私密桌面只能靠名字：EnumWindows 只走调用方自己那张桌面，而
        /// EnumDesktopsW 给的是窗口站上的全部桌面。DesktopProbe 早就证明这条路
        /// 可用，这里只是把它收进助手，免得再单编一个 exe。
        /// </summary>
        public static List<string> DesktopNames()
        {
            List<string> names = new List<string>();
            IntPtr ws = GetProcessWindowStation();
            if (ws == IntPtr.Zero) return names;
            EnumDesktopsW(ws, delegate(IntPtr np, IntPtr p)
            {
                string n = Marshal.PtrToStringUni(np);
                if (!string.IsNullOrEmpty(n) && !names.Contains(n)) names.Add(n);
                return true;
            }, IntPtr.Zero);
            return names;
        }

        /// <summary>
        /// 枚举某张桌面上的可见窗口，**并把桌面句柄交给调用方**。
        ///
        /// 为什么不复用 Native.SnapshotDesktop：它枚举完立刻 CloseDesktop，而抓图
        /// 需要那张桌面还开着。实测踩过 —— 用它拿到的 hwnd 去 PrintWindow，两次
        /// 都返回 false，错误结论是「目标用的表面抓不到」，而同一个窗口在桌面句柄
        /// 保持打开时抓得出来（探针里 640x420、282 色）。所以句柄的生命周期必须
        /// 覆盖到抓图结束，这里让调用方自己 CloseDesktop。
        ///
        /// 返回 null = 打不开这张桌面（跟「桌面上没窗口」是两件事，别混）。
        /// </summary>
        public static List<WinEntry> SnapshotDesktopKeepingHandle(string name, out IntPtr hDesk)
        {
            hDesk = IntPtr.Zero;
            if (string.IsNullOrEmpty(name)) return null;
            IntPtr h = OpenDesktopW(name, 0, false, DESKTOP_READOBJECTS);
            if (h == IntPtr.Zero) return null;
            List<WinEntry> list = new List<WinEntry>();
            EnumDesktopWindows(h, delegate(IntPtr hwnd, IntPtr p)
            {
                if (!IsWindow(hwnd)) return true;
                if (!IsWindowVisible(hwnd)) return true;
                RECT r;
                if (!GetWindowRect(hwnd, out r)) return true;
                WinEntry e = new WinEntry();
                e.Hwnd = hwnd;
                e.Pid = PidOf(hwnd);
                e.Class = ClassOf(hwnd);
                e.Title = TitleOf(hwnd);
                e.X = r.Left; e.Y = r.Top;
                e.W = r.Right - r.Left; e.H = r.Bottom - r.Top;
                e.Visible = true;
                e.Minimized = IsIconic(hwnd);
                list.Add(e);
                return true;
            }, IntPtr.Zero);
            hDesk = h;
            return list;
        }

        /// <summary>
        /// 一张窗口该用多大画布。
        ///
        /// 实测（2026-12-14，本机 150% 缩放，DPI-aware 进程）：
        ///   windowRect = 960x630   clientRect = 936x571   GetDpiForWindow = 96
        ///   而 PrintWindow 无论给多大画布，实际只画 bbox 0,0 .. 640,420
        ///   同一个探测程序改成 DPI-unaware，windowRect 正好 = 640x420，
        ///   与 PrintWindow 的 bbox 完全一致。
        ///
        /// 结论：PrintWindow 画的是**逻辑像素**，而 DPI-aware 进程拿到的是物理矩形，
        /// 两者差一个缩放系数（这里是 1.5），图右下就空一块。
        /// 不能靠 GetDpiForWindow 修：目标进程自己不感知 DPI 时它一律返回 96，
        /// 除出来还是错的。正确做法是在量尺寸这一小段把线程切成 unaware，
        /// 让系统把矩形虚拟化成与 PrintWindow 同一套坐标。
        /// </summary>
        public static bool TryGetCaptureSize(IntPtr hwnd, out int w, out int h)
        {
            w = 0; h = 0;
            // DPI_AWARENESS_CONTEXT_UNAWARE = -1。切了才能拿到逻辑像素。
            IntPtr prev = IntPtr.Zero;
            bool changed = false;
            try
            {
                prev = SetThreadDpiAwarenessContext(new IntPtr(-1));
                changed = prev != IntPtr.Zero;
            }
            catch { }

            try
            {
                RECT cr;
                if (!GetClientRect(hwnd, out cr)) return false;
                int cw = cr.Right - cr.Left;
                int ch = cr.Bottom - cr.Top;
                if (cw <= 0 || ch <= 0) return false;

                // 客户区不含标题栏与边框：按样式把它们加回去，抓出来的图才是整个窗口。
                int style = GetWindowLongW(hwnd, GWL_STYLE);
                int ex = GetWindowLongW(hwnd, -20 /* GWL_EXSTYLE */);
                RECT frame;
                frame.Left = 0; frame.Top = 0; frame.Right = cw; frame.Bottom = ch;
                try { AdjustWindowRectEx(ref frame, style, false, ex); } catch { }

                int fw = frame.Right - frame.Left;
                int fh = frame.Bottom - frame.Top;
                if (fw <= 0 || fh <= 0) { fw = cw; fh = ch; }

                w = fw;
                h = fh;
                return w > 0 && h > 0;
            }
            finally
            {
                if (changed)
                {
                    try { SetThreadDpiAwarenessContext(prev); } catch { }
                }
            }
        }

        /// <summary>
        /// 把一张窗口画进 Bitmap。返回实际用的旗标（0 表示两种都失败）。
        ///
        /// PW_RENDERFULLCONTENT(=2) 是唯一能拿到 DirectComposition 内容的旗标：
        /// 浏览器、Electron、Qt Quick 这些把内容交给 DWM 合成，旗标 0 会得到
        /// 一张只有边框的白图。实测 fallback 到 0 时 distinct 只有个位数。
        /// </summary>
        public static uint CaptureWindowToBitmap(IntPtr hwnd, int w, int h, out Bitmap bmp)
        {
            bmp = null;
            if (w <= 0 || h <= 0) return 0;
            Bitmap b = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(b))
            {
                IntPtr hdc = g.GetHdc();
                try
                {
                    if (PrintWindow(hwnd, hdc, 2)) { bmp = b; return 2; }
                    if (PrintWindow(hwnd, hdc, 0)) { bmp = b; return 0; }
                }
                finally { g.ReleaseHdc(hdc); }
            }
            b.Dispose();
            return 0;
        }
    }

    internal static partial class Program
    {
        /// <summary>
        /// look &lt;pid&gt; &lt;outDir&gt; [--window &lt;hwnd&gt;] [--all]
        ///
        /// 给一个已经跑在私密桌面上的 pid，把它那张桌面上的窗口抓下来。
        /// pid 用来确认「这确实是我方进程」，以及从它的进程树里找候选窗口；
        /// 真正枚举走的是桌面名，因为 EnumWindows 只认调用方自己那张桌面。
        /// </summary>
        private static int Look(List<string> args)
        {
            if (args.Count < 3)
            {
                Console.Error.WriteLine("usage: agent look <pid> <outDir> [--window <hwnd>] [--all]");
                return 2;
            }

            int pid;
            if (!int.TryParse(args[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out pid) || pid <= 0)
            {
                EmitErr("look needs a process id: look <pid> <outDir>");
                return 2;
            }
            string outDir = args[2];
            long wantHwnd = 0;
            bool all = false;
            for (int i = 3; i < args.Count; i++)
            {
                if (args[i] == "--all") { all = true; continue; }
                if (args[i] == "--window" && i + 1 < args.Count)
                {
                    long.TryParse(args[i + 1], NumberStyles.Integer, CultureInfo.InvariantCulture, out wantHwnd);
                    i++;
                }
            }

            if (!Launcher.IsProcessAlive(pid))
            {
                Json dead = new Json();
                dead.Bool("ok", false).Str("error", "process " + pid + " is not running");
                Emit(dead);
                return 3;
            }

            // 目标在哪张桌面上？一个进程的桌面 = 它任何一个顶层窗口的桌面。
            // 没有窗口的进程（控制台程序、还在初始化的 GUI）问不出来，直接说清楚。
            //
            // 这一步只为「找出桌面名」，所以用会自己关句柄的 SnapshotDesktop 就够。
            // 真正抓图要用下面那个保留句柄的版本。
            string desk = null;
            foreach (string d in Native.DesktopNames())
            {
                if (d == Launcher.InputDesktopName()) continue;  // 用户桌面不抓
                List<Native.WinEntry> probe = Native.SnapshotDesktop(d);
                if (probe == null) continue;
                foreach (Native.WinEntry e in probe)
                {
                    if (e.Pid == pid) { desk = d; break; }
                }
                if (desk != null) break;
            }

            if (desk == null)
            {
                // 可能是目标还没画窗口，也可能是它就在用户桌面上。
                // 后者不抓：抓用户桌面上的窗口属于「盯着用户」，不是这个工具的职责。
                Json none = new Json();
                none.Bool("ok", false)
                    .Str("error", "no visible window of pid " + pid + " on any non-input desktop yet. "
                                + "It may not have drawn one, or it is running on the user's own desktop "
                                + "(this tool only captures private desktops).")
                    .Int("pid", pid);
                Emit(none);
                return 4;
            }

            // 句柄要活到抓图结束 —— 见 SnapshotDesktopKeepingHandle 的注释。
            IntPtr hDesk;
            List<Native.WinEntry> wins = Native.SnapshotDesktopKeepingHandle(desk, out hDesk);
            if (wins == null)
            {
                Json ne = new Json();
                ne.Bool("ok", false).Str("error", "could not open desktop " + desk).Int("pid", pid);
                Emit(ne);
                return 4;
            }

            try
            {
                System.IO.Directory.CreateDirectory(outDir);

                // 候选：本次 pid 的进程树里的、看得过去的窗口。
                List<Native.WinEntry> cand = new List<Native.WinEntry>();
                foreach (Native.WinEntry e in wins)
                {
                    if (!IsOurs(e.Pid, pid)) continue;
                    if (!Native.LooksLikeMainWindow(e.Hwnd, e.W, e.H, e.Class)) continue;
                    if (wantHwnd != 0 && e.Hwnd.ToInt64() != wantHwnd) continue;
                    cand.Add(e);
                }

                if (cand.Count == 0)
                {
                    Json none = new Json();
                    none.Bool("ok", false)
                        .Str("error", "pid " + pid + " has no capturable window on " + desk
                                    + " (found " + wins.Count + " window(s) on that desktop, none matched)")
                        .Str("desktop", desk)
                        .Int("pid", pid)
                        .Raw("allWindows", Native.SnapshotJson(wins));
                    Emit(none);
                    return 4;
                }

                // 默认只抓面积最大的那个：调用方说「看看它现在什么样」，指的是主窗。
                cand.Sort(delegate(Native.WinEntry a, Native.WinEntry b)
                {
                    long aa = (long)a.W * a.H, bb = (long)b.W * b.H;
                    return bb.CompareTo(aa);
                });

                List<string> saved = new List<string>();
                StringBuilder arr = new StringBuilder();
                int limit = all ? cand.Count : 1;
                for (int i = 0; i < limit; i++)
                {
                    Native.WinEntry e = cand[i];
                    // 画布尺寸按窗口自己的 DPI 算，不用 GetWindowRect —— 150% 缩放下
                    // 那个矩形是物理像素，PrintWindow 只画逻辑像素，图右下会空一块。
                    int cw, ch;
                    if (!Native.TryGetCaptureSize(e.Hwnd, out cw, out ch)) { cw = e.W; ch = e.H; }
                    Bitmap bmp;
                    uint flag = Native.CaptureWindowToBitmap(e.Hwnd, cw, ch, out bmp);
                    if (bmp == null || flag == 0)
                    {
                        if (bmp != null) bmp.Dispose();
                        continue;
                    }
                    string name = "look-" + e.Hwnd.ToInt64().ToString(CultureInfo.InvariantCulture)
                                + (i == 0 ? "" : "-" + i) + ".png";
                    string full = System.IO.Path.Combine(outDir, name);
                    bmp.Save(full, ImageFormat.Png);
                    int ow = bmp.Width, oh = bmp.Height;
                    bmp.Dispose();
                    saved.Add(full);

                    if (arr.Length > 0) arr.Append(',');
                    arr.Append("{\"hwnd\":").Append(e.Hwnd.ToInt64())
                       .Append(",\"pid\":").Append(e.Pid)
                       .Append(",\"w\":").Append(ow)
                       .Append(",\"h\":").Append(oh)
                       .Append(",\"rectW\":").Append(e.W)
                       .Append(",\"rectH\":").Append(e.H)
                       .Append(",\"class\":\"").Append(Json.Escape(e.Class)).Append('"')
                       .Append(",\"title\":\"").Append(Json.Escape(e.Title)).Append('"')
                       .Append(",\"printFlag\":").Append(flag)
                       .Append(",\"file\":\"").Append(Json.Escape(full)).Append("\"}");
                }

                if (saved.Count == 0)
                {
                    Json fail = new Json();
                    fail.Bool("ok", false)
                        .Str("error", "PrintWindow failed for every candidate window on " + desk
                                    + " (the target may draw through a surface PrintWindow cannot read)")
                        .Str("desktop", desk)
                        .Int("pid", pid)
                        .Raw("candidates", Native.SnapshotJson(cand));
                    Emit(fail);
                    return 5;
                }

                Json j = new Json();
                j.Bool("ok", true)
                 .Int("pid", pid)
                 .Str("desktop", desk)
                 .Str("inputDesktop", Launcher.InputDesktopName())
                 .Int("windowsOnDesktop", wins.Count)
                 .Int("candidates", cand.Count)
                 .Int("captured", saved.Count)
                 .Raw("images", "[" + arr.ToString() + "]");
                Emit(j);
                return 0;
            }
            finally
            {
                if (hDesk != IntPtr.Zero) Native.CloseDesktop(hDesk);
            }
        }
    }
}
