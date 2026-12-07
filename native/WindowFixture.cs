// 最小可见窗口程序 —— 反向验证专用。
//
// 干什么：只做一件事，建一个带标题的普通窗口停在那里，等被关掉。
// 为什么需要它：反向验证要「故意抢一次前台」，就得有一个属于我方进程的可见窗口
// 让我们去抢。记事本一类不能用作靶子 —— Win11 上它们是打包应用，
// 起出来的 pid 和实际持有窗口的 pid 不是一个，父链对不上。
//
// 这个程序的 pid 就是窗口持有者，父链干净可追。

using System;
using System.Windows.Forms;

namespace SilentCapture
{
    internal static class WindowFixture
    {
        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            string title = args.Length > 0 ? args[0] : "silent-capture window fixture";

            Form f = new Form();
            f.Text = title;
            f.Width = 640;
            f.Height = 420;
            f.StartPosition = FormStartPosition.Manual;
            f.Left = 300;
            f.Top = 300;
            Label l = new Label();
            l.Text = "foreground steal target\r\npid=" + System.Diagnostics.Process.GetCurrentProcess().Id;
            l.Dock = DockStyle.Fill;
            l.TextAlign = System.Drawing.ContentAlignment.MiddleCenter;
            l.Font = new System.Drawing.Font("Microsoft YaHei", 14F);
            f.Controls.Add(l);

            Application.Run(f);
        }
    }
}
