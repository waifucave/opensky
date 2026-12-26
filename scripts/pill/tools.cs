// The stage and the person on Windows, for scripts/pill/run.mjs, as scripts/pill/stage.swift and person.swift.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

static class Tools {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, int dx, int dy, int data, IntPtr extra);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();

  class Stage : Form {
    public int Presses;
    protected override void WndProc(ref Message m) {
      if (m.Msg == 0x201 || m.Msg == 0xA1) Presses++;
      base.WndProc(ref m);
    }
  }

  [STAThread] static void Main(string[] a) {
    SetProcessDPIAware();
    if (a[0] == "stage") {
      var area = Screen.PrimaryScreen.WorkingArea; bool full = false, held = false; string last = "", path = a[1];
      var form = new Stage { Text = "Stage", StartPosition = FormStartPosition.Manual, Location = area.Location, Size = new Size(area.Width, area.Height / 2), BackColor = Color.FromArgb(237, 237, 237) };
      if (a.Length > 2 && a[2] == "button") {
        var save = new Button { Text = "Save", Location = new Point(400, 100), Size = new Size(140, 50) };
        save.Click += (s, e) => File.AppendAllText(path + ".saved", "s");
        form.Controls.Add(save);
      }
      form.KeyPreview = true; form.KeyDown += (s, e) => held = true; form.KeyUp += (s, e) => held = false;
      var timer = new System.Windows.Forms.Timer { Interval = 15 };
      timer.Tick += (s, e) => {
        bool front = GetForegroundWindow() == form.Handle;
        var now = "{\"active\":" + (front ? "true" : "false") + ",\"key\":" + (front && form.ContainsFocus ? "true" : "false") + ",\"presses\":" + form.Presses + ",\"held\":" + (held ? "true" : "false") + ",\"full\":" + (full ? "true" : "false") + "}";
        if (now != last) { last = now; File.AppendAllText(path, now + "\n"); }
        if (File.Exists(path + ".move")) { File.Delete(path + ".move"); form.Top += 76; }
        if (File.Exists(path + ".mini")) { File.Delete(path + ".mini"); form.WindowState = FormWindowState.Minimized; }
        if (File.Exists(path + ".full")) { File.Delete(path + ".full"); form.FormBorderStyle = FormBorderStyle.None; form.Bounds = Screen.PrimaryScreen.Bounds; full = true; }
      };
      form.Shown += (s, e) => { SetForegroundWindow(form.Handle); form.Activate(); timer.Start(); };
      Application.Run(form);
    } else if (a[0] == "click" || a[0] == "move") {
      SetCursorPos(int.Parse(a[1]), int.Parse(a[2])); mouse_event(1, 0, 0, 0, IntPtr.Zero); Thread.Sleep(50);
      if (a[0] == "click") { mouse_event(2, 0, 0, 0, IntPtr.Zero); Thread.Sleep(50); mouse_event(4, 0, 0, 0, IntPtr.Zero); }
    } else if (a[0] == "windows") {
      var found = new List<string>();
      for (int i = 1; i < a.Length; i++) { RECT r; var hwnd = new IntPtr(long.Parse(a[i])); if (IsWindowVisible(hwnd) && GetWindowRect(hwnd, out r)) found.Add("{\"number\":" + a[i] + ",\"x\":" + r.Left + ",\"y\":" + r.Top + ",\"width\":" + (r.Right - r.Left) + ",\"height\":" + (r.Bottom - r.Top) + "}"); }
      Console.WriteLine("[" + string.Join(",", found) + "]");
    } else if (a[0] == "photo") {
      var b = Screen.PrimaryScreen.Bounds;
      using (var picture = new Bitmap(b.Width, b.Height)) { using (var g = Graphics.FromImage(picture)) g.CopyFromScreen(0, 0, 0, 0, b.Size); picture.Save(a[1]); }
    } else if (a[0] == "pixel") {
      using (var picture = new Bitmap(a[1])) { var c = picture.GetPixel(int.Parse(a[2]), int.Parse(a[3])); Console.WriteLine("[" + c.R + "," + c.G + "," + c.B + "]"); }
    }
  }
}
