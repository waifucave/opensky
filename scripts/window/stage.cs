// scripts/window/stage.swift's windows on Windows.
using System;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

static class Stage {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT rect, int size);
  static bool cover, full;
  static readonly Point[] Marks = { new Point(40, 40), new Point(280, 40), new Point(40, 150) };
  static readonly Color[] Colors = { Color.Red, Color.Lime, Color.Blue };

  static void Say(string row) { Console.WriteLine("{" + row + "}"); Console.Out.Flush(); }
  /// The frame that is seen: Windows' own one is wider by its invisible borders.
  static Rectangle Seen(Form form) { RECT r; DwmGetWindowAttribute(form.Handle, 9, out r, 16); return Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom); }
  static void Place(Form form, int[] to) {
    for (int i = 0; i < 2; i++) { var seen = Seen(form); form.Bounds = new Rectangle(form.Left + to[0] - seen.X, form.Top + to[1] - seen.Y, form.Width + to[2] - seen.Width, form.Height + to[3] - seen.Height); }
  }

  class Window : Form {
    public Window(string title) {
      Text = title; StartPosition = FormStartPosition.Manual; KeyPreview = true; DoubleBuffered = true; ResizeRedraw = true;
      BackColor = cover ? Color.Magenta : Color.FromArgb(31, 36, 51);
      if (cover) { FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false; }
    }
    protected override bool ShowWithoutActivation { get { return cover; } }
    protected override void OnPaint(PaintEventArgs e) {
      if (!cover) for (int i = 0; i < 3; i++) using (var brush = new SolidBrush(Colors[i])) e.Graphics.FillRectangle(brush, Marks[i].X - 10, Marks[i].Y - 10, 20, 20);
    }
    protected override void OnMouseDown(MouseEventArgs e) {
      var at = PointToScreen(e.Location); var seen = Seen(this);
      Say("\"press\":[" + (at.X - seen.X) + "," + (at.Y - seen.Y) + "],\"window\":\"" + Text + "\"");
    }
    protected override void OnKeyPress(KeyPressEventArgs e) { Say("\"text\":\"" + (e.KeyChar < ' ' ? ' ' : e.KeyChar) + "\",\"window\":\"" + Text + "\""); }
  }

  static void Report(Window form) {
    var seen = Seen(form); var inner = form.PointToScreen(Point.Empty); int x = inner.X - seen.X, y = inner.Y - seen.Y;
    var row = "\"frame\":[" + seen.X + "," + seen.Y + "," + seen.Width + "," + seen.Height + "],\"window\":\"" + form.Text + "\",\"number\":" + form.Handle.ToInt64()
      + ",\"active\":" + (GetForegroundWindow() == form.Handle ? "true" : "false") + ",\"full\":" + (full ? "true" : "false") + ",\"scale\":1";
    if (!cover) row += ",\"marks\":[" + string.Join(",", Marks.Select(m => "[" + (m.X + x) + "," + (m.Y + y) + "]")) + "],\"menu\":[" + (190 + x) + "," + (170 + y) + "]";
    Say(row);
  }

  [STAThread] static void Main(string[] a) {
    SetProcessDPIAware();
    cover = a.Contains("cover");
    var form = new Window(cover ? "Cover" : "Stage") { Bounds = new Rectangle(200, 200, 320, 240), TopMost = cover };
    if (!cover) {
      var menu = new ContextMenu(Enumerable.Range(1, 8).Select(i => new MenuItem("Choice " + i, (s, e) => Say("\"choice\":\"Choice " + i + "\""))).ToArray());
      var button = new Button { Text = "Choose", BackColor = SystemColors.Control, Bounds = new Rectangle(130, 158, 120, 25), TabStop = false };
      button.Click += (s, e) => menu.Show(button, new Point(0, button.Height));
      form.Controls.Add(button);
    }
    Form dialog = null, second = null; Rectangle home = Rectangle.Empty;
    var run = new System.Windows.Forms.Timer { Interval = 20 }; int step = 2, done = 0;
    run.Tick += (s, e) => { form.Left += step; if (++done % 100 == 0) step = -step; };
    Action<string> command = line => {
      var part = line.Split(' '); var n = part.Skip(1).Select(v => (int)double.Parse(v, System.Globalization.CultureInfo.InvariantCulture)).ToArray();
      switch (part[0]) {
        case "place": Place(form, n); break;
        case "least": form.MinimumSize = new Size(n[0], n[1]); break;
        case "run": run.Start(); break;
        case "still": run.Stop(); break;
        case "dialog": dialog = new Window("Dialog") { Owner = form, FormBorderStyle = FormBorderStyle.FixedDialog, Bounds = new Rectangle(form.Left + 200, form.Top + 150, 220, 160) }; dialog.Show(); break;
        case "nodialog": dialog.Close(); break;
        case "second": second = new Window("Second") { Bounds = new Rectangle(form.Left + 40, form.Top + 30, 260, 160) }; second.Show(); second.Activate(); break;
        case "nosecond": second.Close(); break;
        case "minimize": form.WindowState = FormWindowState.Minimized; break;
        case "full":
          full = !full;
          if (full) { home = form.Bounds; form.FormBorderStyle = FormBorderStyle.None; form.Bounds = Screen.PrimaryScreen.Bounds; } else { form.FormBorderStyle = FormBorderStyle.Sizable; form.Bounds = home; }
          break;
        case "front": // (Windows lets a program behind go over the others only this way.)
          form.TopMost = true; form.TopMost = false; form.Activate(); SetForegroundWindow(form.Handle); break;
        case "level": form.TopMost = n[0] > 0; break;
        case "quit": Environment.Exit(0); break;
      }
      Application.DoEvents();
      Report(form);
    };
    form.Shown += (s, e) => {
      if (!cover) { SetForegroundWindow(form.Handle); form.Activate(); }
      Report(form);
      new Thread(() => { string line; while ((line = Console.ReadLine()) != null) { var one = line.Trim(); form.BeginInvoke((Action)(() => command(one))); } Environment.Exit(0); }) { IsBackground = true }.Start();
    };
    Application.Run(form);
  }
}
