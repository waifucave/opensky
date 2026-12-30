// OpenSky's Windows driver. JSON lines on stdin and stdout. Loaded by driver.ps1 into Windows PowerShell,
// so this file stays within C# 5.
//
// An act on an attached app goes through UI Automation, or a message to the control's own window, and leaves the
// person's pointer, keyboard and front window alone. A click, a scroll or a drag it takes in neither way is refused before
// anything is done: an attached app never uses the person's mouse. Typing and keys it takes in no other way bring it
// forward for a moment. Every reply to an act says which it was: "background", "foreground", or "brief" when the app came
// to the front by itself for a moment and the person's window was put back. The real pointer is foreground mode's alone
// (`screen_input`).

using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using Forms = System.Windows.Forms;

namespace OpenSky {
  public class DriverError : Exception {
    public readonly string Code;
    /// The display an app is on that needs the person's keyboard.
    public string Display;
    public DriverError(string code, string message) : base(message) { Code = code; }
  }

  static class Native {
    public delegate bool EnumProc(IntPtr hwnd, IntPtr data);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct SIZE { public int Width, Height; }
    [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IShellItemImageFactory { [PreserveSig] int GetImage(SIZE size, int flags, out IntPtr bitmap); }
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    public static extern void SHCreateItemFromParsingName(string path, IntPtr context, ref Guid id, [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory item);
    [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr item);
    [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO {
      public int cbSize; public int flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret;
    }
    [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx, dy; public int mouseData; public uint dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] public struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public UNION u; }

    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc proc, IntPtr data);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc proc, IntPtr data);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentProcessId();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr RealChildWindowFromPoint(IntPtr parent, POINT point);
    [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hwnd, ref POINT point);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
    [DllImport("user32.dll")] public static extern short VkKeyScan(char ch);
    [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint type);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
    [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] public static extern int DwmGetWindowRect(IntPtr hwnd, int attribute, out RECT value, int size);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern int GetApplicationUserModelId(IntPtr process, ref uint length, StringBuilder id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);
    // The pill's windows.
    [StructLayout(LayoutKind.Sequential, Pack = 1)] public struct BLENDFUNCTION { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }
    [StructLayout(LayoutKind.Sequential)] public struct TRACKMOUSEEVENT { public int cbSize; public uint dwFlags; public IntPtr hwndTrack; public uint dwHoverTime; }
    [DllImport("user32.dll", SetLastError = true)] public static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr screen, ref POINT at, ref SIZE size, IntPtr from, ref POINT fromAt, uint key, ref BLENDFUNCTION blend, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
    [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr dc, IntPtr item);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
    public delegate void WindowEvent(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")] public static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module, WindowEvent callback, uint process, uint thread, uint flags);
    [DllImport("user32.dll")] public static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint action, uint param, out int value, uint flags);
    [DllImport("user32.dll")] public static extern bool TrackMouseEvent(ref TRACKMOUSEEVENT track);
    [DllImport("user32.dll")] public static extern IntPtr GetMessageExtraInfo();
    public delegate IntPtr MouseHook(int code, IntPtr message, IntPtr data);
    [StructLayout(LayoutKind.Sequential)] public struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData, flags, time; public IntPtr dwExtraInfo; }
    [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetWindowsHookEx(int kind, MouseHook hook, IntPtr module, uint thread);
    [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT point, uint flags);
    [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr monitor, int kind, out uint x, out uint y);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr ShellExecute(IntPtr owner, string verb, string file, string args, string folder, int show);
  }

  // The pill: who is using this computer, and the person's Stop (src/pill.mjs). Two windows over all others on a thread of their own: the words let every
  // click through, Stop doesn't. Neither takes the focus, and Windows leaves both out of every picture of the screen.
  static class Pill {
    // The driver marks the mouse input that it sends, so that Stop never takes the agent's press for the person's.
    public static readonly IntPtr OwnMark = new IntPtr(0x4F53);
    const int Height = 36, Around = 24, WidestName = 240, Inset = 4;
    const string Rest = " using your computer";

    internal class Layer : Forms.NativeWindow {
      readonly bool through, pointer;
      public readonly bool Excluded;
      bool down, over;
      public Layer(bool through, bool pointer = false) {
        this.through = through;
        this.pointer = pointer;
        CreateHandle(new Forms.CreateParams { Caption = pointer ? "" : "OpenSky", Style = unchecked((int)0x80000000), ExStyle = 0x80000 | 0x80 | 0x08000000 | (pointer ? 0 : 0x8) | (through ? 0x20 : 0) });
        // Left out of pictures (Windows 10 2004 and later; an older one says no, and the pill is seen in them).
        Excluded = Native.SetWindowDisplayAffinity(Handle, 0x11);
      }
      public void Draw(Bitmap picture, int x, int y, byte alpha) {
        var screen = Native.GetDC(IntPtr.Zero); var dc = Native.CreateCompatibleDC(screen); var bits = picture.GetHbitmap(Color.FromArgb(0)); var before = Native.SelectObject(dc, bits);
        try {
          var at = new Native.POINT { X = x, Y = y }; var size = new Native.SIZE { Width = picture.Width, Height = picture.Height }; var from = new Native.POINT();
          var blend = new Native.BLENDFUNCTION { SourceConstantAlpha = alpha, AlphaFormat = 1 };
          Native.UpdateLayeredWindow(Handle, screen, ref at, ref size, dc, ref from, 0, ref blend, 2);
        } finally { Native.SelectObject(dc, before); Native.DeleteObject(bits); Native.DeleteDC(dc); Native.ReleaseDC(IntPtr.Zero, screen); }
      }
      // Shown over the others, at its place and size, with no focus.
      public void Show(bool on) { Native.SetWindowPos(Handle, new IntPtr(-1), 0, 0, 0, 0, 0x1u | 0x2u | 0x10u | (on ? 0x40u : 0x80u)); if (!on) { down = false; over = false; } }
      static bool ThePersons { get { return Native.GetMessageExtraInfo() != OwnMark; } }
      protected override void WndProc(ref Forms.Message m) {
        if (pointer && m.Msg == 0x3D) { m.Result = IntPtr.Zero; return; } // no accessible object
        if (pointer && m.Msg == 0x84) { m.Result = new IntPtr(-1); return; } // hit goes through
        if (!through) {
          if (m.Msg == 0x21) { m.Result = new IntPtr(3); return; } // pressed: no focus
          if (m.Msg == 0x20) { Forms.Cursor.Current = Forms.Cursors.Arrow; m.Result = new IntPtr(1); return; }
          if (m.Msg == 0x200 && !over) {
            over = true;
            var track = new Native.TRACKMOUSEEVENT { cbSize = Marshal.SizeOf(typeof(Native.TRACKMOUSEEVENT)), dwFlags = 2, hwndTrack = Handle };
            Native.TrackMouseEvent(ref track);
            PointerOnStop(true);
          }
          if (m.Msg == 0x2A3) { over = false; PointerOnStop(false); }
          if (m.Msg == 0x201) { down = ThePersons; return; }
          if (m.Msg == 0x202) { var pressed = down && ThePersons; down = false; if (pressed) Press(); return; }
        }
        base.WndProc(ref m);
      }
    }

    static Forms.Control thread;
    static Layer words, stop;
    static Forms.Timer ticks;
    static string name = "OpenSky", color = "#1767D2", darkColor, displayName;
    static bool shown, onStop, away;
    static long owner;
    static int alpha, untilTick;
    static double[] card;
    static double[][] points = new double[0][];
    static Rectangle at;

    internal static void OnThread(Action body) {
      if (thread == null) {
        var ready = new ManualResetEvent(false);
        var own = new Thread(() => {
          try { Native.SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
          var control = new Forms.Control(); control.CreateControl(); var made = control.Handle;
          words = new Layer(true); stop = new Layer(false);
          ticks = new Forms.Timer { Interval = 15 }; ticks.Tick += (s, e) => Tick();
          thread = control; ready.Set();
          Forms.Application.Run();
        }) { IsBackground = true };
        own.SetApartmentState(ApartmentState.STA);
        own.Start();
        ready.WaitOne();
      }
      thread.Invoke(body);
    }

    public static object Show(long whose, string who, string ground, string darkGround, string display, double seconds, double[] cardAt) {
      OnThread(() => {
        owner = whose; name = who; color = ground.Length > 0 ? ground : "#1767D2"; darkColor = darkGround.Length > 0 ? darkGround : null; card = cardAt;
        if (display.Length > 0) displayName = display;
        untilTick = unchecked(Environment.TickCount + (int)Math.Min(seconds * 1000, int.MaxValue / 2));
        if (!shown) { shown = true; alpha = 0; }
        Put();
        ticks.Start();
      });
      return new object[] { words.Handle.ToInt64(), stop.Handle.ToInt64() };
    }
    public static void CardIs(double[] cardAt) { if (thread != null) OnThread(() => { card = cardAt; if (shown) Put(); }); }
    public static void Hide() { if (thread != null) OnThread(() => { shown = false; stop.Show(false); }); }
    /// An act is about to look up or press these places: the pill is off them when this returns, or not there at all while it lasts.
    public static void StandClear(params double[][] places) {
      if (thread != null) OnThread(() => { if (!shown) return; points = places; var before = at; if (away) Put(); else { Place(); if (away) Put(); else if (at != before) Draw(); } });
    }
    /// The act is over: one that found no place is there again.
    public static void Back() { if (thread != null) OnThread(() => { if (shown && away) { points = new double[0][]; Put(); } }); }
    /// Where it stands, empty while it is not there.
    public static Rectangle Where() { var there = Rectangle.Empty; if (thread != null) OnThread(() => { if (shown && !away) there = at; }); return there; }
    static void Put() { Place(); if (!away) Draw(); words.Show(!away); stop.Show(!away); }

    // While the driver holds a mouse button, Windows gives every press to the window that button went down on, the person's press on Stop too. For that long
    // the pill's thread listens to the mouse itself.
    static IntPtr hook;
    static bool hooked;
    static readonly Native.MouseHook onMouse = OnMouse;
    public static void Holding(bool held) {
      if (thread == null) return;
      OnThread(() => {
        if (held && shown && hook == IntPtr.Zero) hook = Native.SetWindowsHookEx(14, onMouse, Native.GetModuleHandle(null), 0);
        else if (!held && hook != IntPtr.Zero) { Native.UnhookWindowsHookEx(hook); hook = IntPtr.Zero; }
      });
    }
    static IntPtr OnMouse(int code, IntPtr message, IntPtr data) {
      if (code == 0 && (message.ToInt32() == 0x201 || message.ToInt32() == 0x202)) {
        var mouse = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(data, typeof(Native.MSLLHOOKSTRUCT));
        if (mouse.dwExtraInfo != OwnMark) {
          Native.RECT r;
          if (message.ToInt32() == 0x201) {
            hooked = shown && !away && Native.GetWindowRect(stop.Handle, out r) && mouse.pt.X >= r.Left && mouse.pt.X < r.Right && mouse.pt.Y >= r.Top && mouse.pt.Y < r.Bottom;
            if (hooked) { thread.BeginInvoke(new Action(Press)); return new IntPtr(1); }
          } else if (hooked) { hooked = false; return new IntPtr(1); }
        }
      }
      return Native.CallNextHookEx(hook, code, message, data);
    }

    static void Tick() {
      if (shown && unchecked(untilTick - Environment.TickCount) <= 0) { shown = false; stop.Show(false); }
      if (shown && (alpha == 255 || away)) return;
      if (shown) alpha = Math.Min(255, alpha + 24); else alpha = Math.Max(0, alpha - 24);
      Draw();
      if (alpha == 0) { words.Show(false); stop.Show(false); points = new double[0][]; onStop = false; ticks.Stop(); }
    }

    static void PointerOnStop(bool over) { onStop = over; if (shown) Draw(); }

    static void Press() {
      if (!shown) return;
      shown = false; alpha = 0; onStop = false; points = new double[0][];
      stop.Show(false); words.Show(false); ticks.Stop();
      Driver.PersonStopped(owner);
    }

    // ---- where it stands, and how it looks

    static Forms.Screen Display() { return Forms.Screen.AllScreens.FirstOrDefault(s => string.Equals(s.DeviceName, displayName, StringComparison.OrdinalIgnoreCase)) ?? Forms.Screen.PrimaryScreen; }
    static float Scale() {
      var bounds = Display().Bounds; uint x = 96, y;
      try { if (Native.GetDpiForMonitor(Native.MonitorFromPoint(new Native.POINT { X = bounds.X + bounds.Width / 2, Y = bounds.Y + bounds.Height / 2 }, 2), 0, out x, out y) != 0) x = 96; } catch (DllNotFoundException) { }
      return x / 96f;
    }
    static Font Letters(float scale) { return new Font("Segoe UI Semibold", 13 * scale, FontStyle.Regular, GraphicsUnit.Pixel); }
    static float Width(Graphics graphics, string text, Font font) { return graphics.MeasureString(text, font, 10000, Format()).Width; }
    static StringFormat Format() { return new StringFormat(StringFormat.GenericTypographic) { FormatFlags = StringFormatFlags.MeasureTrailingSpaces | StringFormatFlags.NoWrap }; }

    struct Shape { public string Name; public float NameWidth, RestWidth, StopWidth, Whole; }
    static Shape Measure(Graphics graphics, Font font, float s) {
      var kept = name;
      while (kept.Length > 1 && Width(graphics, kept == name ? kept : kept + "\u2026", font) > WidestName * s) kept = kept.Substring(0, kept.Length - 1);
      if (kept != name) kept = kept.TrimEnd() + "\u2026";
      var shape = new Shape { Name = kept, NameWidth = Width(graphics, kept, font), RestWidth = Width(graphics, Rest, font), StopWidth = (12 + 10 + 7 + 12) * s + Width(graphics, "Stop", font) };
      shape.Whole = 16 * s + shape.NameWidth + shape.RestWidth + 14 * s + shape.StopWidth + Inset * s;
      return shape;
    }

    // The foreground window without a title bar that covers its whole display.
    static bool FrontIsFullScreen(Rectangle display) {
      var front = Native.GetForegroundWindow(); Native.RECT r;
      if (front == IntPtr.Zero || !Native.GetWindowRect(front, out r) || (Native.GetWindowLong(front, -16) & 0xC00000) == 0xC00000) return false;
      var text = new StringBuilder(64); Native.GetClassName(front, text, text.Capacity);
      return text.ToString() != "Progman" && text.ToString() != "WorkerW" && r.Left <= display.Left && r.Top <= display.Top && r.Right >= display.Right && r.Bottom >= display.Bottom;
    }

    static void Place() {
      var display = Display(); var s = Scale(); int width;
      using (var none = new Bitmap(1, 1)) using (var graphics = Graphics.FromImage(none)) using (var font = Letters(s)) width = (int)Math.Ceiling(Measure(graphics, font, s).Whole);
      int height = (int)(Height * s), top = display.WorkingArea.Top + (int)((FrontIsFullScreen(display.Bounds) ? 60 : 8) * s), gap = (int)(8 * s), far = (int)(16 * s);
      var home = new Rectangle(display.Bounds.X + (display.Bounds.Width - width) / 2, top, width, height);
      if (card != null) {
        var open = new RectangleF((float)card[0], (float)card[1], (float)card[2], (float)card[3]); var near = home; near.Inflate(gap, gap);
        if (open.IntersectsWith(near)) home.Y = (int)Math.Ceiling(open.Bottom) + gap;
      }
      var left = home; left.X = display.Bounds.X + far;
      var right = home; right.X = display.Bounds.Right - far - width;
      away = true;
      foreach (int down in new[] { 0, (int)(120 * s) }) foreach (var one in new[] { home, left, right }) {
        var place = one; place.Y += down;
        var around = place; around.Inflate((int)(12 * s), (int)(12 * s));
        if (!points.Any(p => around.Contains((int)p[0], (int)p[1]))) { at = place; away = false; return; }
      }
    }

    static double Part(int value) { var c = value / 255.0; return c <= 0.04045 ? c / 12.92 : Math.Pow((c + 0.055) / 1.055, 2.4); }
    static double Light(Color c) { return 0.2126 * Part(c.R) + 0.7152 * Part(c.G) + 0.0722 * Part(c.B); }
    internal static bool Dark() {
      try { using (var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")) return key != null && Convert.ToInt32(key.GetValue("AppsUseLightTheme", 1)) == 0; } catch (Exception) { return false; }
    }
    // White words, on the colour made as much darker as they need to be read, or dark words on a colour that is nearly white.
    static void Colors(out Color ground, out Color ink) {
      Color given; try { given = ColorTranslator.FromHtml(Dark() && darkColor != null ? darkColor : color); } catch (Exception) { given = ColorTranslator.FromHtml("#1767D2"); }
      ink = Color.FromArgb(20, 20, 20); ground = given;
      if (Light(given) > 0.7) return;
      ink = Color.White;
      for (double keep = 1; 1.05 / (Light(ground) + 0.05) < 4.5 && keep > 0; ) { keep -= 0.02; ground = Color.FromArgb((int)(given.R * keep), (int)(given.G * keep), (int)(given.B * keep)); }
    }
    static System.Drawing.Drawing2D.GraphicsPath Round(RectangleF box) {
      var path = new System.Drawing.Drawing2D.GraphicsPath(); float d = box.Height;
      path.AddArc(box.X, box.Y, d, d, 90, 180); path.AddArc(box.Right - d, box.Y, d, d, 270, 180); path.CloseFigure();
      return path;
    }

    /// What was drawn last, for a check: no picture of the screen shows it.
    public static void Picture(string path) { OnThread(() => { if (last != null) last.Save(path, ImageFormat.Png); }); }
    static Bitmap last;

    static void Draw() {
      var s = Scale(); int around = (int)(Around * s); Color ground, ink; Colors(out ground, out ink);
      using (var picture = new Bitmap(at.Width + 2 * around, at.Height + 2 * around, PixelFormat.Format32bppPArgb))
      using (var graphics = Graphics.FromImage(picture)) using (var font = Letters(s)) {
        graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        graphics.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
        var shape = Measure(graphics, font, s); var body = new RectangleF(around, around, at.Width, at.Height);
        for (int i = 12; i >= 1; i--) {
          var soft = body; soft.Inflate(i * s * 0.9f, i * s * 0.9f); soft.Offset(0, 4 * s);
          using (var path = Round(soft)) using (var brush = new SolidBrush(Color.FromArgb(6, 0, 0, 0))) graphics.FillPath(brush, path);
        }
        using (var path = Round(body)) using (var brush = new SolidBrush(ground)) using (var line = new Pen(Color.FromArgb(40, ink), s)) {
          graphics.FillPath(brush, path);
          var inner = body; inner.Inflate(-s / 2, -s / 2); using (var edge = Round(inner)) graphics.DrawPath(line, edge);
        }
        var part = new RectangleF(body.Right - Inset * s - shape.StopWidth, body.Y + Inset * s, shape.StopWidth, body.Height - 2 * Inset * s);
        using (var path = Round(part)) using (var brush = new SolidBrush(Color.FromArgb(onStop ? 87 : 46, Light(ground) < 0.03 ? Color.White : Color.Black))) graphics.FillPath(brush, path);
        using (var brush = new SolidBrush(ink)) {
          var y = body.Y + (body.Height - font.GetHeight(graphics)) / 2;
          graphics.DrawString(shape.Name, font, brush, body.X + 16 * s, y, Format());
          graphics.DrawString(Rest, font, brush, body.X + 16 * s + shape.NameWidth, y, Format());
          using (var square = new System.Drawing.Drawing2D.GraphicsPath()) {
            float left = part.X + 12 * s, up = part.Y + part.Height / 2 - 5 * s, side = 10 * s, d = 5 * s;
            square.AddArc(left, up, d, d, 180, 90); square.AddArc(left + side - d, up, d, d, 270, 90); square.AddArc(left + side - d, up + side - d, d, d, 0, 90); square.AddArc(left, up + side - d, d, d, 90, 90);
            square.CloseFigure();
            graphics.FillPath(brush, square);
          }
          graphics.DrawString("Stop", font, brush, part.X + 29 * s, y, Format());
        }
        graphics.Flush();
        if (last != null) last.Dispose();
        last = (Bitmap)picture.Clone();
        words.Draw(picture, at.X - around, at.Y - around, (byte)alpha);
        var cut = Rectangle.Round(part);
        using (var own = picture.Clone(cut, PixelFormat.Format32bppPArgb)) stop.Draw(own, at.X - around + cut.X, at.Y - around + cut.Y, (byte)alpha);
      }
    }
  }

  class AppInfo {
    public string Id, Name, Path;
    public uint Pid;
    public IntPtr Window;
    public string Title;
  }

  class Installed { public string Id, Name, Target, Launch; }

  class Published {
    public AutomationElement Element;
    public string Role;
    public System.Windows.Rect Bounds;
    public bool Secure;
    public List<string> Actions;
  }

  public static class Driver {
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue, RecursionLimit = 200 };
    const int MaxNodes = 2500;
    const int PersonQuietMs = 800;
    const int OwnInputMarginMs = 150;
    static int lastOwnInput;
    static bool ownInputSent;
    static readonly List<ushort> heldKeys = new List<ushort>();
    static readonly Dictionary<string, List<Published>> published = new Dictionary<string, List<Published>>();
    static readonly Dictionary<string, IntPtr> publishedWindow = new Dictionary<string, IntPtr>();
    static readonly Dictionary<string, System.Windows.Rect> publishedFrame = new Dictionary<string, System.Windows.Rect>();
    // The field a click chose in an app that is not in front, where typing then goes.
    static readonly Dictionary<string, AutomationElement> chosen = new Dictionary<string, AutomationElement>();
    static List<Installed> installed;
    static DateTime installedAt;

    public static void Run() {
      var thread = new Thread(Loop);
      thread.SetApartmentState(ApartmentState.STA);
      thread.Start();
      thread.Join();
    }

    static void Loop() {
      try { Native.SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
      var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
      output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\n" };
      var pictures = Environment.GetEnvironmentVariable("OPENSKY_POINTER_PICTURES");
      if (!String.IsNullOrEmpty(pictures)) {
        Attached.Pictures(pictures, (Dictionary<string, object>)Json.DeserializeObject(input.ReadToEnd()));
        return;
      }
      var lines = new BlockingCollection<string>();
      new Thread(() => {
        string read;
        while ((read = input.ReadLine()) != null) { if (read.Trim().Length > 0) { NoteStopped(read); lines.Add(read); } }
        lines.CompleteAdding();
      }) { IsBackground = true }.Start();
      foreach (var line in lines.GetConsumingEnumerable()) {
        object id = null;
        var reply = new Dictionary<string, object>();
        try {
          var message = (Dictionary<string, object>)Json.DeserializeObject(line);
          message.TryGetValue("id", out id);
          currentAct = id == null ? -1 : Convert.ToInt32(id);
          currentOwner = Text(message, "cmd") == "screen_input" ? (long)Number(message, "owner", 0) : KeysOf(message);
          editOwner = Text(message, "keys") == "ask" ? (long)Number(message, "editOwner", 0) : 0;
          Attached.Prepare(message);
          reply["result"] = Handle(message);
          reply["ok"] = true;
        } catch (Exception raw) {
          var error = raw is System.Reflection.TargetInvocationException && raw.InnerException != null ? raw.InnerException : raw;
          var known = error as DriverError;
          reply["ok"] = false;
          if (error is ElementNotAvailableException) known = new DriverError("element_not_found", "That element is gone. Read the app's state again.");
          reply["error"] = Map("code", known != null ? known.Code : "driver_error", "message", known != null ? known.Message : error.GetType().Name + ": " + error.Message, "display", known != null ? known.Display : null);
        }
        currentAct = -1; currentOwner = editOwner = 0;
        reply["id"] = id;
        lock (output) output.WriteLine(Json.Serialize(reply));
      }
    }
    static StreamWriter output;

    // Whose act runs, where it works with the person's own mouse or keyboard: the number of the sign that names them (src/pill.mjs), else 0. The newest word
    // about the sign, and the last owner the person stopped: nothing older is taken up, and nothing more is done or shown for that one.
    static long currentOwner, editOwner, stoppedOwner; static double newestSign;
    /// The person pressed Stop on this one's sign. The act of theirs that runs ends by `Stopped`; another session's goes on.
    public static void PersonStopped(long owner) {
      if (owner > Interlocked.Read(ref stoppedOwner)) Interlocked.Exchange(ref stoppedOwner, owner);
      lock (output) output.WriteLine("{\"event\":\"stop_pressed\",\"owner\":" + owner + "}");
    }
    static object SignIs(Dictionary<string, object> message) {
      double number = Number(message, "number", 0); long owner = (long)Number(message, "owner", 0);
      if (number > 0 && number <= newestSign) return Map("applied", false);
      newestSign = number;
      bool stopped = owner > 0 && owner <= Interlocked.Read(ref stoppedOwner);
      if (owner == 0 || stopped || Number(message, "seconds", 0) <= 0) { Pill.Hide(); return Map("applied", owner == 0, "stopped", stopped); }
      return Map("applied", true, "windows", Pill.Show(owner, Text(message, "name"), Text(message, "color"), Text(message, "darkColor"), Text(message, "display"), Number(message, "seconds", 0), CardOf(message)));
    }
    // `keys` of an attached app's text or key: "ask", or whose the person's keyboard is while the app has to come forward for it.
    static long KeysOf(Dictionary<string, object> message) { object keys; return !message.TryGetValue("keys", out keys) || keys == null || keys is string ? 0 : Convert.ToInt64(keys); }
    static void NeedKeyboard(Dictionary<string, object> message, AppInfo app) {
      if (Text(message, "keys") != "ask") return;
      LeaveToPerson();
      var frame = Frame(app.Window); var middle = new Point((int)(frame.X + frame.Width / 2), (int)(frame.Y + frame.Height / 2));
      throw new DriverError("needs_screen", app.Name + " has to come forward for this. Nothing was done.") { Display = Forms.Screen.FromPoint(middle).DeviceName };
    }
    static double[] CardOf(Dictionary<string, object> message) {
      if (!Has(message, "card")) return null;
      var card = (Dictionary<string, object>)message["card"];
      return new[] { Number(card, "x", 0), Number(card, "y", 0), Number(card, "width", 0), Number(card, "height", 0) };
    }

    // The acts whose call was stopped, by request id. The lines are read on a thread of their own, since a held key or a long text
    // keeps this one busy for seconds.
    static readonly HashSet<int> stoppedActs = new HashSet<int>();
    static int currentAct = -1;

    static IEnumerable<int> ActsOf(Dictionary<string, object> message) {
      object acts; if (!message.TryGetValue("acts", out acts) || acts == null) yield break;
      foreach (var act in (IEnumerable)acts) yield return Convert.ToInt32(act);
    }

    static void NoteStopped(string line) {
      if (!line.Contains("\"stop_act\"")) return;
      Dictionary<string, object> message;
      try { message = (Dictionary<string, object>)new JavaScriptSerializer().DeserializeObject(line); } catch (ArgumentException) { return; }
      if (Text(message, "cmd") != "stop_act") return;
      lock (stoppedActs) stoppedActs.UnionWith(ActsOf(message));
    }

    static bool Stopped() {
      if (editOwner > 0 && editOwner == Interlocked.Read(ref stoppedOwner)) return true;
      if (currentOwner > 0 && currentOwner <= Interlocked.Read(ref stoppedOwner)) return true;
      lock (stoppedActs) return stoppedActs.Contains(currentAct);
    }

    /// Holds a key or a button for this long, or until its call is stopped.
    static void Hold(int ms) {
      int since = Environment.TickCount;
      while (!Stopped()) { int left = ms - MsSince(since); if (left <= 0) return; Thread.Sleep(Math.Min(left, 50)); }
    }

    // ---- small helpers

    static Dictionary<string, object> Map(params object[] pairs) {
      var map = new Dictionary<string, object>();
      for (int i = 0; i < pairs.Length; i += 2) map[(string)pairs[i]] = pairs[i + 1];
      return map;
    }
    static string Text(Dictionary<string, object> message, string key) { object value; return message.TryGetValue(key, out value) && value != null ? value.ToString() : ""; }
    static bool Has(Dictionary<string, object> message, string key) { object value; return message.TryGetValue(key, out value) && value != null; }
    static double Number(Dictionary<string, object> message, string key, double fallback) { object value; return message.TryGetValue(key, out value) && value != null ? Convert.ToDouble(value, System.Globalization.CultureInfo.InvariantCulture) : fallback; }
    static bool Same(string a, string b) { return !string.IsNullOrEmpty(a) && string.Equals(a, b, StringComparison.OrdinalIgnoreCase); }
    static string WindowText(IntPtr hwnd) { var text = new StringBuilder(512); Native.GetWindowText(hwnd, text, text.Capacity); return text.ToString(); }
    static string WindowClass(IntPtr hwnd) { var text = new StringBuilder(256); Native.GetClassName(hwnd, text, text.Capacity); return text.ToString(); }
    static uint PidOf(IntPtr hwnd) { uint pid; Native.GetWindowThreadProcessId(hwnd, out pid); return pid; }

    // ---- which app a window belongs to

    static bool Cloaked(IntPtr hwnd) { int value; return Native.DwmGetWindowAttribute(hwnd, 14, out value, 4) == 0 && value != 0; }

    static bool IsAppWindow(IntPtr hwnd) {
      if (!Native.IsWindowVisible(hwnd) || Cloaked(hwnd)) return false;
      if ((Native.GetWindowLong(hwnd, -20) & 0x80) != 0) return false; // tool window
      var name = WindowClass(hwnd);
      if (name == "Progman" || name == "WorkerW" || name == "Shell_TrayWnd" || name == "Shell_SecondaryTrayWnd") return false;
      return WindowText(hwnd).Length > 0;
    }

    static string ExePath(uint pid) {
      var handle = Native.OpenProcess(0x1000, false, pid);
      if (handle == IntPtr.Zero) return "";
      try {
        var text = new StringBuilder(1024); uint size = 1024;
        return Native.QueryFullProcessImageName(handle, 0, text, ref size) ? text.ToString() : "";
      } finally { Native.CloseHandle(handle); }
    }

    // One identifier per app: its app user model id when it is a packaged app, else its program's file name.
    static string PackagedId(uint pid) {
      var handle = Native.OpenProcess(0x1000, false, pid);
      if (handle == IntPtr.Zero) return "";
      try {
        var text = new StringBuilder(256); uint length = 256;
        return Native.GetApplicationUserModelId(handle, ref length, text) == 0 ? text.ToString() : "";
      } catch (EntryPointNotFoundException) { return ""; } finally { Native.CloseHandle(handle); }
    }

    static AppInfo AppOf(IntPtr hwnd) {
      uint pid = PidOf(hwnd);
      if (WindowClass(hwnd) == "ApplicationFrameWindow") {
        uint frame = pid;
        Native.EnumChildWindows(hwnd, (child, data) => { uint inner = PidOf(child); if (inner != frame) { pid = inner; return false; } return true; }, IntPtr.Zero);
      }
      var path = ExePath(pid);
      var packaged = PackagedId(pid);
      var name = "";
      if (path.Length > 0) {
        try { name = (FileVersionInfo.GetVersionInfo(path).FileDescription ?? "").Trim(); } catch (FileNotFoundException) { }
        if (name.Length == 0) name = Path.GetFileNameWithoutExtension(path);
      }
      var id = packaged.Length > 0 ? packaged : path.Length > 0 ? Path.GetFileName(path).ToLowerInvariant() : "pid:" + pid;
      return new AppInfo { Id = id, Name = name.Length > 0 ? name : WindowText(hwnd), Path = path, Pid = pid, Window = hwnd, Title = WindowText(hwnd) };
    }

    // Front to back.
    static List<AppInfo> Windows() {
      var found = new List<AppInfo>();
      Native.EnumWindows((hwnd, data) => { if (IsAppWindow(hwnd)) found.Add(AppOf(hwnd)); return true; }, IntPtr.Zero);
      return found;
    }

    static Dictionary<string, object> Public(AppInfo app) {
      return Map("id", app.Id, "displayName", app.Name, "path", app.Path, "isRunning", true, "pid", (int)app.Pid);
    }

    static bool Means(AppInfo app, string query) {
      var bare = Path.GetFileNameWithoutExtension(app.Path);
      return Same(app.Id, query) || Same(app.Name, query) || Same(app.Path, query) || Same(bare, query) || Same(app.Title, query);
    }

    static AppInfo Running(string query) {
      var windows = Windows();
      var front = Native.GetForegroundWindow();
      return windows.FirstOrDefault(a => a.Window == front && Means(a, query))
        ?? windows.FirstOrDefault(a => Means(a, query) && !Native.IsIconic(a.Window))
        ?? windows.FirstOrDefault(a => Means(a, query));
    }

    // Everything in the Start menu's app list, by the name the person sees.
    static List<Installed> InstalledApps() {
      if (installed != null && (DateTime.UtcNow - installedAt).TotalSeconds < 60) return installed;
      var found = new List<Installed>();
      try {
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application"));
        foreach (dynamic item in shell.NameSpace("shell:AppsFolder").Items()) {
          string name = item.Name, path = item.Path, target = "";
          try { target = (string)item.ExtendedProperty("System.Link.TargetParsingPath") ?? ""; } catch (Exception) { }
          var program = target.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? target : path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? path : "";
          found.Add(new Installed { Name = name, Target = program, Launch = path, Id = program.Length > 0 ? Path.GetFileName(program).ToLowerInvariant() : path });
        }
      } catch (Exception) { }
      installed = found; installedAt = DateTime.UtcNow;
      return found;
    }

    static string Full(string path) { try { return Path.GetFullPath(path); } catch (Exception) { return ""; } }

    static Installed Known(string query) {
      if (query.IndexOf('\\') >= 0 || query.IndexOf('/') >= 0) {
        var full = Full(query);
        if (!full.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || !File.Exists(full)) return null;
        var name = "";
        try { name = (FileVersionInfo.GetVersionInfo(full).FileDescription ?? "").Trim(); } catch (Exception) { }
        return new Installed { Id = Path.GetFileName(full).ToLowerInvariant(), Name = name.Length > 0 ? name : Path.GetFileNameWithoutExtension(full), Target = full, Launch = full };
      }
      var listed = InstalledApps().FirstOrDefault(a => Same(a.Name, query) || Same(a.Id, query) || Same(a.Launch, query) || Same(Path.GetFileNameWithoutExtension(a.Target), query));
      if (listed != null) return listed;
      var file = query.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? query : query + ".exe";
      foreach (var folder in new[] { Environment.SystemDirectory, Environment.GetFolderPath(Environment.SpecialFolder.Windows) }) {
        var candidate = Path.Combine(folder, Path.GetFileName(file));
        if (File.Exists(candidate)) return Known(candidate);
      }
      using (var key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\" + Path.GetFileName(file))) {
        var path = key == null ? null : key.GetValue(null) as string;
        if (path != null && File.Exists(path.Trim('"'))) return Known(path.Trim('"'));
      }
      return null;
    }

    static bool IsRunning(string query) {
      if (Running(query) != null) return true;
      var known = Known(query);
      return known != null && Running(known.Id) != null;
    }

    static AppInfo Resolve(string query, bool launch) {
      var app = Running(query);
      if (app != null) return app;
      var known = Known(query);
      if (known != null) { app = Running(known.Id); if (app != null) return app; }
      if (!launch) throw new DriverError("app_not_found", "No running app matches " + query);
      if (known == null) throw new DriverError("app_not_found", "No app matches " + query);
      var before = Native.GetForegroundWindow();
      var file = known.Target.Length > 0 ? known.Target : "shell:AppsFolder\\" + known.Launch;
      // Shown without being activated; an app that comes forward by itself is put behind the person's window again.
      if ((long)Native.ShellExecute(IntPtr.Zero, "open", file, null, null, 4) <= 32) throw new DriverError("launch_failed", known.Name + " did not start");
      var deadline = DateTime.UtcNow.AddSeconds(10);
      while (DateTime.UtcNow < deadline) {
        Thread.Sleep(100);
        app = Running(known.Id);
        if (app == null) continue;
        Thread.Sleep(300);
        if (before != IntPtr.Zero && Native.GetForegroundWindow() == app.Window && before != app.Window) ToFront(before);
        return Running(known.Id) ?? app;
      }
      throw new DriverError("launch_failed", "Started " + known.Name + " but no window appeared");
    }

    static object Identify(string query) {
      var app = Running(query);
      if (app != null) return Public(app);
      var known = Known(query);
      if (known == null) return null;
      app = Running(known.Id);
      if (app != null) return Public(app);
      return Map("id", known.Id, "displayName", known.Name, "path", known.Target, "isRunning", false);
    }

    // The app's own icon as a small PNG in base64, as Windows shows it in the Start menu; null where there is none.
    static string AppIcon(string query) {
      var known = Known(query);
      var running = known == null ? Running(query) : null;
      if (running != null) known = Known(running.Path);
      if (known == null) return null;
      foreach (var place in new[] { "shell:AppsFolder\\" + known.Launch, known.Target }) {
        if (place.Length == 0) continue;
        var bitmap = IntPtr.Zero;
        try {
          var id = typeof(Native.IShellItemImageFactory).GUID;
          Native.IShellItemImageFactory item;
          Native.SHCreateItemFromParsingName(place, IntPtr.Zero, ref id, out item);
          if (item.GetImage(new Native.SIZE { Width = 64, Height = 64 }, 4, out bitmap) != 0) continue; // 4: the icon alone, never a picture of a file
          using (var flat = Image.FromHbitmap(bitmap)) {
            var bits = flat.LockBits(new Rectangle(0, 0, flat.Width, flat.Height), ImageLockMode.ReadOnly, flat.PixelFormat);
            try {
              // The bitmap's fourth byte is its transparency, which FromHbitmap keeps and leaves unnamed.
              using (var whole = Image.GetPixelFormatSize(flat.PixelFormat) == 32 ? new Bitmap(flat.Width, flat.Height, bits.Stride, PixelFormat.Format32bppPArgb, bits.Scan0) : new Bitmap(flat))
              using (var clear = whole.Clone(new Rectangle(0, 0, whole.Width, whole.Height), PixelFormat.Format32bppArgb))
              using (var png = new MemoryStream()) {
                clear.Save(png, ImageFormat.Png);
                if (png.Length <= 48 * 1024) return Convert.ToBase64String(png.ToArray());
              }
            } finally { flat.UnlockBits(bits); }
          }
        } catch (Exception) { } finally { if (bitmap != IntPtr.Zero) Native.DeleteObject(bitmap); }
      }
      return null;
    }

    static object ListApps() {
      var apps = new List<object>();
      var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
      foreach (var app in Windows()) if (seen.Add(app.Id)) apps.Add(Public(app));
      foreach (var item in InstalledApps()) if (seen.Add(item.Id)) apps.Add(Map("id", item.Id, "displayName", item.Name, "path", item.Target, "isRunning", false));
      return apps;
    }

    // One transparent, non-activating window immediately above each target.
    // Its position changes on window events, with no idle tracking timer.
    sealed class Attached : IDisposable {
      static readonly Dictionary<string, Attached> live = new Dictionary<string, Attached>();
      readonly string id;
      readonly IntPtr target;
      readonly uint pid;
      readonly Pill.Layer layer = new Pill.Layer(true, true);
      readonly Forms.Timer timer = new Forms.Timer();
      readonly Native.WindowEvent changed;
      readonly List<IntPtr> hooks = new List<IntPtr>();
      static Dictionary<string, object> tracks;
      static readonly Bitmap[][] slots = new Bitmap[16][];
      Bitmap[] art;
      PointF? point;
      PointF from, delta;
      Bitmap last;
      int started, touched;
      bool disposed, animate;
      string kind;

      Attached(string id, IntPtr target) {
        this.id = id; this.target = target; pid = PidOf(target);
        timer.Tick += (s, e) => { timer.Stop(); Paint(); };
        changed = (hook, what, hwnd, obj, child, thread, time) => {
          if (disposed || (what != 3 && (hwnd != target || obj != 0 || child != 0))) return;
          if (what == 0x8001) Dispose(); else Paint();
        };
        Watch(3, 3, 0); // foreground changed
        Watch(0x16, 0x17, pid); // minimised or restored
        Watch(0x8001, 0x8003, pid); // gone, shown or hidden
        Watch(0x800B, 0x800B, pid); // position
        Watch(0x8017, 0x8018, pid); // cloaked on another desktop
      }
      void Watch(uint first, uint lastEvent, uint owner) {
        var handle = Native.SetWinEventHook(first, lastEvent, IntPtr.Zero, changed, owner, 0, 2);
        if (handle != IntPtr.Zero) hooks.Add(handle);
      }
      public void Dispose() {
        if (disposed) return;
        disposed = true;
        live.Remove(id);
        foreach (var hook in hooks) Native.UnhookWinEvent(hook);
        timer.Dispose();
        layer.DestroyHandle();
        if (last != null) last.Dispose();
      }
      static Bitmap Decode(string data) {
        using (var stream = new MemoryStream(Convert.FromBase64String(data)))
        using (var source = new Bitmap(stream)) {
          return source.Clone(new Rectangle(0, 0, source.Width, source.Height), PixelFormat.Format32bppPArgb);
        }
      }
      static void Install(Dictionary<string, object> data) {
        if (Has(data, "motion")) tracks = (Dictionary<string, object>)data["motion"];
        if (!Has(data, "install")) return;
        foreach (var pair in (Dictionary<string, object>)data["install"]) {
          int i = Int32.Parse(pair.Key);
          var pictures = (IList)pair.Value;
          if (i < 0 || i >= slots.Length || pictures.Count != 20) continue;
          var previous = slots[i];
          slots[i] = pictures.Cast<string>().Select(Decode).ToArray();
          if (previous != null && !live.Values.Any(p => p.art == previous)) foreach (var image in previous) image.Dispose();
        }
      }
      public static void Prepare(Dictionary<string, object> message) {
        if (!Has(message, "pointer")) return;
        var drawing = (Dictionary<string, object>)message["pointer"];
        if (Has(drawing, "install")) try { Pill.OnThread(() => Install(drawing)); } catch (Exception) { }
      }
      public static void Show(Dictionary<string, object> message, AppInfo app = null, PointF? at = null) {
        if (!Has(message, "pointer")) return;
        var drawing = (Dictionary<string, object>)message["pointer"];
        string id = Text(drawing, "id"), kind = Text(drawing, "kind");
        if (id.Length == 0) return;
        try { Pill.OnThread(() => {
          Attached one;
          live.TryGetValue(id, out one);
          if (kind == "move" && (one == null || !Has(drawing, "window") ||
              Text((Dictionary<string, object>)drawing["window"], "id") != one.target.ToInt64().ToString())) return;
          if (app != null && one != null && one.target != app.Window) { one.Dispose(); one = null; }
          if (kind == "hide") { if (one != null) one.Dispose(); return; }
          var images = Has(drawing, "day") ? slots[(int)Number(drawing, Has(drawing, "darkColor") && Pill.Dark() ? "night" : "day", 0)] : null;
          if (one == null) {
            if (app == null || app.Window == IntPtr.Zero || images == null) return;
            live[id] = one = new Attached(id, app.Window);
            if (!one.layer.Excluded) { one.Dispose(); return; }
          }
          bool fresh = one.art == null;
          if (images != null) one.art = images;
          one.touched = Environment.TickCount;
          if (kind == "think" && !fresh && one.kind != "wait" && one.kind != "rest" && one.kind != "done") return;
          int enabled;
          one.animate = Native.SystemParametersInfo(0x1042, 0, out enabled, 0) && enabled != 0;
          one.kind = fresh && kind == "think" && one.animate ? "appear" : kind;
          one.started = Environment.TickCount;
          one.delta = PointF.Empty;
          if (at.HasValue) {
            one.point = at;
            if (kind == "drag") one.kind = "drop";
          } else if (Has(drawing, "at")) {
            var next = Pair(drawing, "at");
            if (kind == "move" && one.animate && one.point.HasValue && one.point.Value != next) {
              one.from = one.point.Value;
              one.delta = new PointF(next.X - one.from.X, next.Y - one.from.Y);
            } else {
              one.point = next;
              if (kind == "move") one.kind = "rest";
            }
          }
          one.Paint();
        }); } catch (Exception) { }
      }
      public static object Picture(Dictionary<string, object> message) {
        var result = Map();
        Pill.OnThread(() => {
          Attached one;
          if (!live.TryGetValue(Text(message, "pointerId"), out one) || one.last == null) return;
          result["number"] = one.layer.Handle.ToInt64();
          result["visible"] = Native.IsWindowVisible(one.layer.Handle);
          result["above"] = Native.GetWindow(one.target, 3) == one.layer.Handle;
          if (Has(message, "path")) one.last.Save(Text(message, "path"), ImageFormat.Png);
        });
        return result;
      }

      static PointF Pair(Dictionary<string, object> item, string key) {
        if (!Has(item, key)) return PointF.Empty;
        var xy = (IList)item[key];
        return new PointF(Convert.ToSingle(xy[0]), Convert.ToSingle(xy[1]));
      }
      static Dictionary<string, object> Sample(string action, int ms, bool reduce, PointF d, out int next) {
        if (action == "move") action = d.X*d.X + d.Y*d.Y < 150*150 ? "short" : "long";
        var rows = (IList)tracks[(reduce ? "quiet-" : "") + action];
        int i = rows.Count - 1;
        next = -1;
        while (i > 0) {
          int time = (int)Number((Dictionary<string, object>)rows[i], "ms", 0);
          if (time <= ms) break;
          next = time;
          i--;
        }
        return (Dictionary<string, object>)rows[i];
      }
      static PointF Offset(Dictionary<string, object> pose, PointF d) {
        double k = Number(pose, "progress", 1), arc = Number(pose, "arc", 0);
        return new PointF((float)(d.X*k - d.Y*arc), (float)(d.Y*k + d.X*arc));
      }
      static void Stamp(Graphics g, Bitmap[] images, Dictionary<string, object> pose, PointF d, float scale) {
        const double degrees = 180/Math.PI;
        double dir = Math.Atan2(d.Y, d.X), turn = dir + .75*Math.PI;
        double rotation = Math.Max(-1.15, Math.Min(1.15, .62*Math.Atan2(Math.Sin(turn), Math.Cos(turn))));
        float stretch = (float)Number(pose, "stretch", 0), size = (float)Number(pose, "size", 1);
        g.TranslateTransform((float)Number(pose, "x", 0), (float)Number(pose, "y", 0));
        if (stretch != 0) {
          g.RotateTransform((float)(dir*degrees));
          g.ScaleTransform(1+stretch, 1-.7f*stretch);
          g.RotateTransform((float)(-dir*degrees));
        }
        double angle = Number(pose, "angle", 0) + Number(pose, "turn", 0)*rotation + (d.X < 0 ? -1 : 1)*Number(pose, "tip", 0);
        g.RotateTransform((float)(angle*degrees));
        g.ScaleTransform(size, size);
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode = PixelOffsetMode.Half;
        int offset = 5*Math.Max(0, Math.Min(2, (int)Math.Ceiling(scale)-1));
        foreach (IList layer in (IList)pose["layers"]) {
          int index = Convert.ToInt32(layer[0]);
          var bitmap = images[index < 5 ? index + offset : index];
          var rect = index < 5 ? new Rectangle(-3,-3,32,32) : new Rectangle(-16,-16,56,56);
          float alpha = Convert.ToSingle(layer[1]);
          if (alpha >= 1) g.DrawImage(bitmap, rect);
          else using (var attr = new ImageAttributes()) {
            attr.SetColorMatrix(new ColorMatrix { Matrix33 = alpha });
            g.DrawImage(bitmap, rect, 0, 0, bitmap.Width, bitmap.Height, GraphicsUnit.Pixel, attr);
          }
        }
      }
      public static void Pictures(string folder, Dictionary<string, object> proof) {
        Install(proof);
        int i = 0;
        foreach (Dictionary<string, object> cell in (IList)proof["cells"]) {
          int next, s = (int)Number(cell, "scale", 1);
          var d = Pair(cell, "delta");
          var pose = Sample(Text(cell, "kind"), (int)Number(cell, "ms", 0), Text(cell, "reduce") == "True", d, out next);
          var p = Offset(pose, d);
          using (var picture = new Bitmap((int)Number(cell, "width", 0)*s, (int)Number(cell, "height", 0)*s, PixelFormat.Format32bppPArgb)) {
            using (var g = Graphics.FromImage(picture)) {
              g.ScaleTransform(s, s);
              g.TranslateTransform((float)Number(cell,"x",0)+p.X, (float)Number(cell,"y",0)+p.Y);
              g.ScaleTransform((float)Number(cell, "flip", 1), 1);
              Stamp(g, slots[(int)Number(cell, "day", 0)], pose, d, s);
            }
            picture.Save(Path.Combine(folder, "frame-" + i++ + ".png"), ImageFormat.Png);
          }
        }
      }
      void Paint() {
        if (disposed || art == null) return;
        try { Draw(); } catch (Exception) { Dispose(); }
      }
      void Draw() {
        timer.Stop();
        int age = MsSince(started), idle = MsSince(touched), next;
        if (PidOf(target) != pid || !Native.IsWindow(target) || idle >= 30000) { Dispose(); return; }
        var box = Frame(target);
        var p = point ?? new PointF((float)box.Width / 2, (float)box.Height / 2);
        var pose = Sample(kind, age, !animate, delta, out next);
        if (kind == "move") {
          var step = Offset(pose, delta);
          p = new PointF((float)Math.Max(0, Math.Min(box.Width-1, from.X+step.X)), (float)Math.Max(0, Math.Min(box.Height-1, from.Y+step.Y)));
        }
        point = p;
        bool visible = Native.IsWindowVisible(target) && !Native.IsIconic(target) && !Cloaked(target) && p.X >= 0 && p.Y >= 0 && p.X < box.Width && p.Y < box.Height;
        int delay = 30000 - idle;
        if (next >= 0) delay = visible ? Math.Max(16, next-age) : 1500;
        else if (kind == "done") { Dispose(); return; }
        else if (animate && (kind == "appear" || kind == "move" || kind == "click" || kind == "double" || kind == "drop")) {
          kind = "think"; started = Environment.TickCount; delay = visible ? 16 : 1400;
        } else if (kind != "wait" && kind != "drag") kind = "rest";
        timer.Interval = Math.Max(1, delay);
        timer.Start();
        if (!visible) { Native.SetWindowPos(layer.Handle, IntPtr.Zero, 0, 0, 0, 0, 0x97); return; }
        int x = (int)Math.Round(box.X + p.X), y = (int)Math.Round(box.Y + p.Y);
        uint dpi, other;
        if (Native.GetDpiForMonitor(Native.MonitorFromPoint(new Native.POINT { X = x, Y = y }, 2), 0, out dpi, out other) != 0) dpi = 96;
        float s = dpi / 96f, sx = p.X + 42*s > box.Width && p.X >= 42*s ? -1 : 1, sy = p.Y + 42*s > box.Height && p.Y >= 42*s ? -1 : 1;
        int half = (int)Math.Ceiling(52 * s);
        if (last != null) last.Dispose();
        last = new Bitmap(2 * half, 2 * half, PixelFormat.Format32bppPArgb);
        using (var g = Graphics.FromImage(last)) {
          g.TranslateTransform(half, half);
          g.ScaleTransform(s, s);
          g.SetClip(new RectangleF(-p.X/s, -p.Y/s, (float)box.Width/s, (float)box.Height/s));
          g.ScaleTransform(sx, sy);
          Stamp(g, art, pose, delta, s);
        }
        layer.Draw(last, x - half, y - half, 255);
        var before = Native.GetWindow(target, 3); // GW_HWNDPREV
        Native.SetWindowPos(layer.Handle, before, 0, 0, 0, 0, 0x53u | (before == layer.Handle ? 4u : 0u));
      }
    }

    // ---- reading

    static System.Windows.Rect Frame(IntPtr hwnd) {
      Native.RECT rect;
      if (Native.DwmGetWindowRect(hwnd, 9, out rect, 16) != 0) Native.GetWindowRect(hwnd, out rect);
      return new System.Windows.Rect(rect.Left, rect.Top, Math.Max(0, rect.Right - rect.Left), Math.Max(0, rect.Bottom - rect.Top));
    }

    static CacheRequest ReadRequest() {
      var request = new CacheRequest { TreeScope = TreeScope.Element | TreeScope.Descendants, TreeFilter = Automation.ControlViewCondition, AutomationElementMode = AutomationElementMode.Full };
      foreach (var property in new[] {
        AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.BoundingRectangleProperty, AutomationElement.IsEnabledProperty,
        AutomationElement.IsPasswordProperty, AutomationElement.HasKeyboardFocusProperty, AutomationElement.AutomationIdProperty, AutomationElement.HelpTextProperty,
        AutomationElement.IsInvokePatternAvailableProperty, AutomationElement.IsTogglePatternAvailableProperty, AutomationElement.IsSelectionItemPatternAvailableProperty,
        AutomationElement.IsExpandCollapsePatternAvailableProperty, AutomationElement.IsScrollItemPatternAvailableProperty, AutomationElement.IsRangeValuePatternAvailableProperty,
        AutomationElement.IsValuePatternAvailableProperty, AutomationElement.IsTextPatternAvailableProperty,
        ValuePattern.ValueProperty, ValuePattern.IsReadOnlyProperty, TogglePattern.ToggleStateProperty, SelectionItemPattern.IsSelectedProperty,
        ExpandCollapsePattern.ExpandCollapseStateProperty, RangeValuePattern.ValueProperty,
      }) request.Add(property);
      return request;
    }

    static T Cached<T>(AutomationElement element, AutomationProperty property, T fallback) {
      var value = element.GetCachedPropertyValue(property, true);
      return value is T ? (T)value : fallback;
    }

    static string RoleOf(AutomationElement element) {
      var type = Cached<ControlType>(element, AutomationElement.ControlTypeProperty, null);
      if (type == null) return "element";
      if (type == ControlType.Edit) return "text field";
      if (type == ControlType.Document) return "document";
      if (type == ControlType.Hyperlink) return "link";
      return type.ProgrammaticName.Replace("ControlType.", "");
    }

    static List<string> ActionsOf(AutomationElement element) {
      var names = new List<string>();
      if (Cached(element, AutomationElement.IsInvokePatternAvailableProperty, false)) names.Add("press");
      if (Cached(element, AutomationElement.IsTogglePatternAvailableProperty, false)) names.Add("toggle");
      if (Cached(element, AutomationElement.IsSelectionItemPatternAvailableProperty, false)) names.Add("select");
      if (Cached(element, AutomationElement.IsExpandCollapsePatternAvailableProperty, false)) {
        var state = Cached(element, ExpandCollapsePattern.ExpandCollapseStateProperty, ExpandCollapseState.LeafNode);
        if (state == ExpandCollapseState.Expanded) names.Add("collapse"); else if (state != ExpandCollapseState.LeafNode) names.Add("expand");
      }
      if (Cached(element, AutomationElement.IsRangeValuePatternAvailableProperty, false)) { names.Add("increment"); names.Add("decrement"); }
      if (Cached(element, AutomationElement.IsScrollItemPatternAvailableProperty, false)) names.Add("scroll to visible");
      return names;
    }

    static string TextOf(AutomationElement element) {
      object pattern;
      try {
        if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) return ((ValuePattern)pattern).Current.Value ?? "";
        if (element.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) return ((TextPattern)pattern).DocumentRange.GetText(8000) ?? "";
      } catch (InvalidOperationException) { }
      return null;
    }

    // Whether a web page is somewhere below an element. A browser's tabs, New Tab and address field are listed before the page, which can be
    // longer than a list may be.
    static bool HoldsPage(AutomationElement element) {
      if (Cached(element, AutomationElement.AutomationIdProperty, "") == "RootWebArea") return true;
      foreach (AutomationElement child in element.CachedChildren) if (HoldsPage(child)) return true;
      return false;
    }

    static Dictionary<string, object> WindowRef(AppInfo app, System.Windows.Rect frame) {
      return Map("pid", (int)app.Pid, "id", app.Window.ToInt64().ToString(), "screenX", (int)frame.X, "screenY", (int)frame.Y,
        "width", (int)frame.Width, "height", (int)frame.Height);
    }

    static DriverError WindowChanged() { return new DriverError("window_changed", "The window changed or closed. Look again before acting."); }

    static void AimAtWindow(Dictionary<string, object> message, AppInfo app) {
      if (!Has(message, "windowRef")) return;
      var source = (Dictionary<string, object>)message["windowRef"];
      var live = Frame(app.Window);
      if (!Native.IsWindowVisible(app.Window) || Native.IsIconic(app.Window) || (int)app.Pid != Number(source, "pid", -1)
          || app.Window.ToInt64().ToString() != Text(source, "id") || live.Width != Number(source, "width", -1)
          || live.Height != Number(source, "height", -1)) throw WindowChanged();
      var dx = live.X - Number(source, "screenX", 0);
      var dy = live.Y - Number(source, "screenY", 0);
      if (Text(message, "cmd") == "screen_input" && (dx != 0 || dy != 0)) throw WindowChanged();
      foreach (var k in new[] { "x", "fromX", "toX" }) if (Has(message, k)) message[k] = Number(message, k, 0) + dx;
      foreach (var k in new[] { "y", "fromY", "toY" }) if (Has(message, k)) message[k] = Number(message, k, 0) + dy;
      message["windowRef"] = WindowRef(app, live);
    }

    static AppInfo PointerApp(Dictionary<string, object> message, string query) {
      if (!Has(message, "windowRef")) return Resolve(query, true);
      var app = Running(query);
      if (app == null) throw WindowChanged();
      AimAtWindow(message, app);
      // UI Automation's cached bounds are absolute. Refresh point hit testing on a move.
      if (published.ContainsKey(app.Id) && (publishedWindow[app.Id] != app.Window || publishedFrame[app.Id] != Frame(app.Window))) {
        if (Has(message, "elementIndex")) {
          if (publishedWindow[app.Id] != app.Window) throw WindowChanged();
        } else {
          Tree(app);
          AimAtWindow(message, app);
        }
      }
      return app;
    }

    static object Tree(AppInfo app) {
      var frame = Frame(app.Window);
      var root = AutomationElement.FromHandle(app.Window).GetUpdatedCache(ReadRequest());
      var nodes = new List<object>();
      var elements = new List<Published>();
      int focused = -1;
      Action<AutomationElement, int, int, bool> walk = null;
      walk = (element, depth, parent, page) => {
        if (nodes.Count >= MaxNodes || depth > 120) return;
        int index = nodes.Count;
        var bounds = Cached(element, AutomationElement.BoundingRectangleProperty, System.Windows.Rect.Empty);
        if (bounds.IsEmpty || double.IsInfinity(bounds.X)) bounds = new System.Windows.Rect(frame.X, frame.Y, 0, 0);
        var secure = Cached(element, AutomationElement.IsPasswordProperty, false);
        var role = RoleOf(element);
        var actions = ActionsOf(element);
        var states = new List<string>();
        if (!Cached(element, AutomationElement.IsEnabledProperty, true)) states.Add("disabled");
        if (Cached(element, SelectionItemPattern.IsSelectedProperty, false)) states.Add("selected");
        if (Cached(element, TogglePattern.ToggleStateProperty, ToggleState.Off) == ToggleState.On) states.Add("selected");
        if (Cached(element, ExpandCollapsePattern.ExpandCollapseStateProperty, ExpandCollapseState.LeafNode) == ExpandCollapseState.Expanded) states.Add("expanded");
        object value = null;
        // What is in a password field is never read, not even as dots.
        if (!secure) {
          if (Cached(element, AutomationElement.IsValuePatternAvailableProperty, false)) {
            value = Cached(element, ValuePattern.ValueProperty, "");
            if (!Cached(element, ValuePattern.IsReadOnlyProperty, true)) states.Add("settable");
          } else if (role == "document" || role == "text field") value = TextOf(element);
          else if (Cached(element, AutomationElement.IsRangeValuePatternAvailableProperty, false)) value = Cached(element, RangeValuePattern.ValueProperty, 0.0).ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
        if (Cached(element, AutomationElement.HasKeyboardFocusProperty, false)) focused = index;
        nodes.Add(Map("index", index, "role", role, "name", Cached(element, AutomationElement.NameProperty, ""), "value", value,
          "description", secure ? "password field, filled in by the person" : "", "help", Cached(element, AutomationElement.HelpTextProperty, ""),
          "identifier", Cached(element, AutomationElement.AutomationIdProperty, ""),
          "bounds", Map("x", (int)(bounds.X - frame.X), "y", (int)(bounds.Y - frame.Y), "width", (int)bounds.Width, "height", (int)bounds.Height),
          "actions", actions, "states", states, "depth", depth, "parentIndex", parent < 0 ? (object)null : parent));
        elements.Add(new Published { Element = element, Role = role, Bounds = bounds, Secure = secure, Actions = actions });
        // Within the page the order is its own.
        bool inPage = page || Cached(element, AutomationElement.AutomationIdProperty, "") == "RootWebArea";
        var children = element.CachedChildren.Cast<AutomationElement>();
        foreach (var child in inPage ? children : children.OrderBy(item => HoldsPage(item) ? 1 : 0).ToList()) walk(child, depth + 1, index, inPage);
      };
      walk(root, 0, -1, false);
      published[app.Id] = elements;
      publishedWindow[app.Id] = app.Window;
      publishedFrame[app.Id] = frame;
      return Map("app", app.Id, "pid", (int)app.Pid, "windowTitle", app.Title, "focusedIndex", focused < 0 ? (object)null : focused,
        "windowRef", WindowRef(app, frame),
        "window", Map("screenX", (int)frame.X, "screenY", (int)frame.Y, "width", (int)frame.Width, "height", (int)frame.Height, "title", app.Title),
        "minimized", Native.IsIconic(app.Window), "nodes", nodes);
    }

    // The list the caller has, by app. `published` can be newer: where the window moved it is read again, to find what lies at a point.
    static readonly Dictionary<string, List<Published>> numbered = new Dictionary<string, List<Published>>();

    static Published ElementAt(AppInfo app, int index) {
      List<Published> elements;
      if (!numbered.TryGetValue(app.Id, out elements)) { Tree(app); elements = numbered[app.Id] = published[app.Id]; }
      if (index < 0 || index >= elements.Count) throw new DriverError("element_not_found", "No element_index " + index);
      var found = elements[index];
      // The number names the element that was read. If it is gone, or belongs to a window that is no longer the app's, say so.
      if (found.Element.Current.ProcessId <= 0) throw new DriverError("element_not_found", "That element is gone. Read the app's state again.");
      return found;
    }

    // The picture is of the window itself, also when others cover it.
    static object Screenshot(AppInfo app, string path) {
      if (Native.IsIconic(app.Window)) Native.ShowWindow(app.Window, 4);
      Native.RECT outer; Native.GetWindowRect(app.Window, out outer);
      var frame = Frame(app.Window);
      int width = outer.Right - outer.Left, height = outer.Bottom - outer.Top;
      if (width < 2 || height < 2 || frame.Width < 2 || frame.Height < 2) throw new DriverError("screenshot_failed", "The window has no visible size");
      using (var whole = new Bitmap(width, height, PixelFormat.Format32bppRgb)) {
        using (var graphics = Graphics.FromImage(whole)) {
          var hdc = graphics.GetHdc();
          bool drawn = Native.PrintWindow(app.Window, hdc, 2);
          graphics.ReleaseHdc(hdc);
          if (!drawn) throw new DriverError("screenshot_failed", "The window did not draw itself");
        }
        var area = Rectangle.Intersect(new Rectangle((int)frame.X - outer.Left, (int)frame.Y - outer.Top, (int)frame.Width, (int)frame.Height), new Rectangle(0, 0, width, height));
        using (var part = whole.Clone(area, PixelFormat.Format24bppRgb)) part.Save(path, ImageFormat.Png);
        if (area.Width != frame.Width || area.Height != frame.Height) throw WindowChanged();
        return Map("path", path, "width", area.Width, "height", area.Height, "fileWritten", true, "windowRef", WindowRef(app, frame));
      }
    }

    // ---- the real pointer and keyboard

    static int MsSince(int tick) { return unchecked(Environment.TickCount - tick); }

    static bool PersonActive() {
      var info = new Native.LASTINPUTINFO { cbSize = 8 };
      if (!Native.GetLastInputInfo(ref info)) return false;
      int any = MsSince(unchecked((int)info.dwTime));
      return any < PersonQuietMs && (!ownInputSent || any < MsSince(lastOwnInput) - OwnInputMarginMs);
    }

    static void LeaveToPerson() { if (PersonActive()) throw new DriverError("person_active", "The person is using the mouse or keyboard"); }

    static void Send(params Native.INPUT[] inputs) {
      if (Native.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Native.INPUT))) != inputs.Length) throw new DriverError("input_failed", "Windows did not take the input");
      ownInputSent = true; lastOwnInput = Environment.TickCount;
    }

    static Native.INPUT Mouse(uint flags, int data) { var input = new Native.INPUT { type = 0 }; input.u.mi.dwFlags = flags; input.u.mi.mouseData = data; input.u.mi.dwExtraInfo = Pill.OwnMark; return input; }
    static Native.INPUT Key(ushort vk, ushort scan, uint flags) { var input = new Native.INPUT { type = 1 }; input.u.ki.wVk = vk; input.u.ki.wScan = scan; input.u.ki.dwFlags = flags; return input; }
    static void MoveTo(double x, double y) { Native.SetCursorPos((int)x, (int)y); Send(Mouse(0x0001, 0)); }

    static bool Extended(ushort vk) { return (vk >= 0x21 && vk <= 0x28) || vk == 0x2d || vk == 0x2e || vk == 0x5b; }
    static void KeyDown(ushort vk) { heldKeys.Add(vk); Send(Key(vk, (ushort)Native.MapVirtualKey(vk, 0), Extended(vk) ? 1u : 0u)); }
    static void ReleaseKeys() {
      for (int i = heldKeys.Count - 1; i >= 0; i--) Send(Key(heldKeys[i], (ushort)Native.MapVirtualKey(heldKeys[i], 0), 2u | (Extended(heldKeys[i]) ? 1u : 0u)));
      heldKeys.Clear();
    }

    static List<ushort> Codes(Dictionary<string, object> message, string part) {
      var codes = new List<ushort>();
      object raw; if (!message.TryGetValue("combo", out raw) || raw == null) return codes;
      object list; if (!((Dictionary<string, object>)raw).TryGetValue(part, out list) || list == null) return codes;
      foreach (Dictionary<string, object> item in (IEnumerable)list) {
        var name = Text(item, "name");
        int number;
        if (name.Length > 1 && (name[0] == 'F' || name[0] == 'f') && int.TryParse(name.Substring(1), out number) && number >= 1 && number <= 24) { codes.Add((ushort)(0x6f + number)); continue; }
        if (name.StartsWith("KP_") && name.Length == 4 && char.IsDigit(name[3])) { codes.Add((ushort)(0x60 + (name[3] - '0'))); continue; }
        if (name.Length == 1 && !char.IsLetterOrDigit(name[0])) {
          short scan = Native.VkKeyScan(name[0]);
          if (scan == -1) throw new DriverError("key_not_found", "keyNotFound(\"" + name + "\")");
          if ((scan & 0x100) != 0) codes.Insert(0, 0x10);
          codes.Add((ushort)(scan & 0xff)); continue;
        }
        double vk = Number(item, "vk", 0);
        if (vk <= 0) throw new DriverError("key_not_found", "keyNotFound(\"" + name + "\")");
        codes.Add((ushort)vk);
      }
      return codes;
    }

    static void PressKeys(Dictionary<string, object> message, Action during) {
      try {
        foreach (var vk in Codes(message, "modifiers")) { if (Stopped()) return; KeyDown(vk); }
        foreach (var vk in Codes(message, "keys")) { if (Stopped()) return; KeyDown(vk); }
        during();
      } finally { ReleaseKeys(); }
    }

    static void TypeUnicode(string value) {
      foreach (char ch in value.Replace("\r\n", "\n")) {
        if (Stopped()) return;
        if (ch == '\n' || ch == '\r') { Send(Key(0x0d, 0x1c, 0), Key(0x0d, 0x1c, 2)); }
        else if (ch == '\t') { Send(Key(0x09, 0x0f, 0), Key(0x09, 0x0f, 2)); }
        else Send(Key(0, ch, 4), Key(0, ch, 6));
        Thread.Sleep(5);
      }
    }

    static void ToFront(IntPtr hwnd) {
      if (Native.IsIconic(hwnd)) Native.ShowWindow(hwnd, 9);
      var front = Native.GetForegroundWindow();
      if (front == hwnd) return;
      uint other, mine = Native.GetCurrentThreadId();
      uint thread = Native.GetWindowThreadProcessId(front, out other);
      bool joined = thread != 0 && thread != mine && Native.AttachThreadInput(mine, thread, true);
      try { Native.BringWindowToTop(hwnd); Native.SetForegroundWindow(hwnd); } finally { if (joined) Native.AttachThreadInput(mine, thread, false); }
      for (int i = 0; i < 20 && Native.GetForegroundWindow() != hwnd; i++) Thread.Sleep(25);
    }

    // The window the person had in front before an act needed an app there, and the app it gave way to. Typing and keys leave nothing
    // open that closes with the focus, so after them the person's window goes back when the call is over (GiveBack); after a key
    // that opens or walks a menu it stays, because the menu is open.
    static IntPtr personWindow, broughtForward;
    static bool byKeys;

    static bool KeepsFront(Dictionary<string, object> message) {
      return Codes(message, "modifiers").Contains(0x12) || Codes(message, "keys").Any(key => key == 0x12 || key == 0x5d || key == 0x79 || (key >= 0x25 && key <= 0x28));
    }

    static void GiveBack() {
      if (personWindow == IntPtr.Zero) return;
      if (Native.GetForegroundWindow() != broughtForward || PersonActive()) { personWindow = IntPtr.Zero; return; }
      if (!byKeys) return;
      var window = personWindow; personWindow = IntPtr.Zero;
      if (Native.IsWindow(window)) ToFront(window);
    }

    // Brings an attached app forward for an act it can only take there.
    static void Foreground(AppInfo app) {
      LeaveToPerson();
      var before = Native.GetForegroundWindow();
      ToFront(app.Window);
      if (Native.GetForegroundWindow() != app.Window) throw new DriverError("not_in_front", "Windows did not let " + app.Name + " come to the front. Nothing was done.");
      if (before != app.Window) { personWindow = before; broughtForward = app.Window; }
      byKeys = false;
    }

    static void ClickReal(Dictionary<string, object> message, double x, double y) {
      var button = Text(message, "button");
      uint down = 0x0002, up = 0x0004;
      if (button == "right" || button == "r") { down = 0x0008; up = 0x0010; } else if (button == "middle" || button == "m") { down = 0x0020; up = 0x0040; }
      int count = (int)Math.Max(1, Number(message, "count", 1)), hold = (int)(Math.Min(10, Number(message, "duration", 0)) * 1000);
      if (Stopped()) return;
      Pill.StandClear(new[] { x, y });
      MoveTo(x, y); Thread.Sleep(30);
      PressKeys(message, () => {
        Pill.Holding(true);
        try { for (int i = 0; i < count && !Stopped(); i++) { Send(Mouse(down, 0)); Hold(Math.Max(15, hold)); Send(Mouse(up, 0)); if (i + 1 < count) Thread.Sleep(40); } } finally { Pill.Holding(false); }
      });
    }

    static void DragReal(double x, double y, double toX, double toY) {
      if (Stopped()) return;
      Pill.StandClear(new[] { x, y }, new[] { toX, toY });
      MoveTo(x, y); Hold(50);
      if (Stopped()) return;
      Send(Mouse(0x0002, 0));
      Pill.Holding(true);
      try {
        Hold(100);
        for (int step = 1; step <= 16 && !Stopped(); step++) { MoveTo(x + (toX - x) * step / 16, y + (toY - y) * step / 16); Hold(12); }
        Hold(100);
      } finally { Send(Mouse(0x0004, 0)); Pill.Holding(false); }
    }

    static void WheelReal(double x, double y, string direction, double pages) {
      if (Stopped()) return;
      Pill.StandClear(new[] { x, y });
      MoveTo(x, y); Thread.Sleep(20);
      bool sideways = direction == "left" || direction == "right";
      int notches = (int)Math.Max(1, Math.Min(200, Math.Round(pages * 5))), delta = direction == "up" || direction == "right" ? 120 : -120;
      for (int i = 0; i < notches && !Stopped(); i++) { Send(Mouse(sideways ? 0x1000u : 0x0800u, delta)); Thread.Sleep(8); }
    }

    // ---- acts on an attached app

    static bool IsTextTarget(Published item) { return item.Role == "text field" || item.Role == "document"; }

    static void RefuseSecure(AutomationElement element) {
      if (element != null && element.Current.IsPassword) throw new DriverError("secure_field", "A password field is filled in by the person");
    }

    static bool PressPattern(AutomationElement element) {
      object pattern;
      // In a list, a click selects; opening is an action of its own.
      var type = element.Current.ControlType;
      if ((type == ControlType.ListItem || type == ControlType.DataItem || type == ControlType.TreeItem) && element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) { ((SelectionItemPattern)pattern).Select(); return true; }
      if (element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) { ((InvokePattern)pattern).Invoke(); return true; }
      if (element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) { ((TogglePattern)pattern).Toggle(); return true; }
      if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) { ((SelectionItemPattern)pattern).Select(); return true; }
      if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern)) {
        var expand = (ExpandCollapsePattern)pattern;
        if (expand.Current.ExpandCollapseState == ExpandCollapseState.LeafNode) return false;
        if (expand.Current.ExpandCollapseState == ExpandCollapseState.Expanded) expand.Collapse(); else expand.Expand();
        return true;
      }
      return false;
    }

    static DriverError NoWay(AppInfo app, string what) { return new DriverError("no_background_way", app.Name + " doesn't take " + what + " in the background. Nothing was done."); }

    // The innermost of the app's own windows at a place on the screen, also when another app's window covers it. Chrome and what is built
    // on it take the mouse in their outer window; the ones inside can be another tab's.
    static IntPtr WindowAt(AppInfo app, double x, double y) {
      var hwnd = app.Window;
      if (IsChromium(hwnd)) return hwnd;
      while (true) {
        var at = new Native.POINT { X = (int)x, Y = (int)y };
        Native.ScreenToClient(hwnd, ref at);
        var child = Native.RealChildWindowFromPoint(hwnd, at);
        if (child == IntPtr.Zero || child == hwnd) return hwnd;
        hwnd = child;
      }
    }

    // Windows that take the mouse as messages while another app is in front, as measured (scripts/without-pointer): Chrome, Edge and
    // Electron all of it, the file list of File Explorer its clicks, a plain edit control the wheel and the right button.
    static bool IsChromium(IntPtr hwnd) { return WindowClass(hwnd).StartsWith("Chrome_", StringComparison.Ordinal); }
    static bool TakesClicks(IntPtr hwnd) { return IsChromium(hwnd) || WindowClass(hwnd) == "DirectUIHWND"; }

    static IntPtr PlaceIn(IntPtr hwnd, double x, double y) {
      var at = new Native.POINT { X = (int)x, Y = (int)y };
      Native.ScreenToClient(hwnd, ref at);
      return new IntPtr((at.Y << 16) | (at.X & 0xffff));
    }

    static void ClickSent(IntPtr hwnd, double x, double y, string button, int count, int hold) {
      uint down = 0x0201; int held = 1;
      if (button == "right" || button == "r") { down = 0x0204; held = 2; } else if (button == "middle" || button == "m") { down = 0x0207; held = 0x10; }
      var place = PlaceIn(hwnd, x, y);
      if (Stopped()) return;
      Native.PostMessage(hwnd, 0x0200, IntPtr.Zero, place);
      for (int i = 0; i < count && !Stopped(); i++) {
        // Every second press is a double click's, as Windows itself sends it.
        Native.PostMessage(hwnd, i % 2 == 1 ? down + 2 : down, new IntPtr(held), place);
        // Close together, so that nothing the first press sets off comes between the two of a double click.
        if (count == 1 || hold > 0) Hold(Math.Max(15, hold));
        Native.PostMessage(hwnd, down + 1, IntPtr.Zero, place);
        if (i + 1 < count) Thread.Sleep(1);
      }
    }

    // How a window looks, a number for each point, also while it is covered. null when it does not draw itself.
    static int[] LookOf(IntPtr hwnd, out int width) {
      Native.RECT box; Native.GetWindowRect(hwnd, out box);
      width = box.Right - box.Left; int height = box.Bottom - box.Top;
      if (width < 2 || height < 2) return null;
      using (var picture = new Bitmap(width, height, PixelFormat.Format32bppRgb)) {
        using (var graphics = Graphics.FromImage(picture)) {
          var hdc = graphics.GetHdc(); bool drawn = Native.PrintWindow(hwnd, hdc, 2); graphics.ReleaseHdc(hdc);
          if (!drawn) return null;
        }
        var bits = picture.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
        try { var points = new int[width * height]; Marshal.Copy(bits.Scan0, points, 0, points.Length); return points; } finally { picture.UnlockBits(bits); }
      }
    }

    static int WindowsOf(uint pid) { int count = 0; Native.EnumWindows((hwnd, _) => { if (Native.IsWindowVisible(hwnd) && PidOf(hwnd) == pid) count++; return true; }, IntPtr.Zero); return count; }

    // Whether the window answered a message that nothing else confirms; the reply says so. null: it was not looked at.
    static bool? answered;

    // Sends the act and looks for up to a second whether the app's window changed at that place, or by more than a corner such as a clock,
    // or whether the app opened a window (a menu).
    static void Looking(Dictionary<string, object> message, AppInfo app, double x, double y, Action act) {
      object look; int width = 0, later;
      var before = message.TryGetValue("look", out look) && look is bool && (bool)look ? LookOf(app.Window, out width) : null;
      if (before == null) { act(); return; }
      int windows = WindowsOf(app.Pid);
      bool behind = Native.GetForegroundWindow() != app.Window;
      Native.RECT box; Native.GetWindowRect(app.Window, out box);
      int atX = (int)x - box.Left, atY = (int)y - box.Top;
      act();
      answered = Until(() => {
        if (Stopped() || WindowsOf(app.Pid) != windows) return true;
        var after = LookOf(app.Window, out later);
        if (after == null || later != width || after.Length != before.Length) return true;
        int changed = 0, left = int.MaxValue, top = int.MaxValue, right = -1, bottom = -1;
        // An app that came to the front by itself draws its title bar anew; that is no answer to the click.
        int caption = behind && Native.GetForegroundWindow() == app.Window && atY > 48 ? 48 * width : 0;
        for (int i = caption; i < after.Length; i++) {
          if (((after[i] ^ before[i]) & 0xffffff) == 0) continue;
          int px = i % width, py = i / width; changed++;
          if (px < left) left = px; if (px > right) right = px; if (py < top) top = py; if (py > bottom) bottom = py;
        }
        return changed > 0 && (changed >= after.Length / 100 || (atX >= left - 40 && atX <= right + 40 && atY >= top - 40 && atY <= bottom + 40));
      }, 1000);
    }

    // Whether what is drawn at a place belongs to that element: something else, a header that stays put, can lie over it.
    static bool IsAt(AppInfo app, Published item, double x, double y) {
      List<Published> elements;
      if (!published.TryGetValue(app.Id, out elements)) return false;
      var top = elements.Where(e => e.Bounds.Width > 0 && e.Bounds.Contains(x, y)).OrderBy(e => e.Bounds.Width * e.Bounds.Height).FirstOrDefault();
      if (top == null) return false;
      for (var element = top.Element; element != null; element = TreeWalker.ControlViewWalker.GetParent(element)) {
        if (Automation.Compare(element, item.Element)) return true;
        if (element.Current.NativeWindowHandle == app.Window.ToInt32()) return false;
      }
      return false;
    }

    static TextPatternRange TextPlace(AutomationElement element, double x, double y) {
      object pattern;
      if (!element.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) return null;
      try { return ((TextPattern)pattern).RangeFromPoint(new System.Windows.Point(x, y)); }
      catch (ArgumentException) { return null; } catch (InvalidOperationException) { return null; }
    }

    static Published TextAt(AppInfo app, double x, double y) {
      List<Published> elements;
      if (!published.TryGetValue(app.Id, out elements)) { Tree(app); elements = published[app.Id]; }
      return elements.Where(e => !e.Secure && IsTextTarget(e) && e.Bounds.Width > 0 && e.Bounds.Contains(x, y)).OrderBy(e => e.Bounds.Width * e.Bounds.Height).FirstOrDefault();
    }

    static string Click(Dictionary<string, object> message, AppInfo app) {
      double x = Number(message, "x", 0), y = Number(message, "y", 0);
      var button = Text(message, "button");
      int count = (int)Math.Max(1, Number(message, "count", 1)), hold = (int)(Math.Min(10, Number(message, "duration", 0)) * 1000);
      bool left = button == "" || button == "left" || button == "l", keyed = Has(message, "combo"), indexed = Has(message, "elementIndex");
      bool plain = left && count == 1 && hold == 0 && !keyed;
      Published item = null;
      if (indexed) {
        item = ElementAt(app, (int)Number(message, "elementIndex", -1));
        var bounds = item.Element.Current.BoundingRectangle;
        if (!bounds.IsEmpty && bounds.Width > 0) { x = bounds.X + bounds.Width / 2; y = bounds.Y + bounds.Height / 2; }
      } else if (plain) {
        List<Published> elements;
        if (!published.TryGetValue(app.Id, out elements)) { Tree(app); elements = published[app.Id]; }
        // The smallest thing at that point that can be pressed or typed into.
        item = elements.Where(e => e.Bounds.Width > 0 && e.Bounds.Contains(x, y) && (IsTextTarget(e) || e.Actions.Any(a => a == "press" || a == "toggle" || a == "select" || a == "expand" || a == "collapse")))
          .OrderBy(e => e.Bounds.Width * e.Bounds.Height).FirstOrDefault();
      }
      if (Has(message, "pointer")) {
        var frame = Frame(app.Window);
        Attached.Show(message, app, new PointF((float)(x - frame.X), (float)(y - frame.Y)));
      }
      // A message has no key held down with it: the app would look at the person's keyboard.
      if (keyed) throw NoWay(app, "a click with a key held");
      var hwnd = WindowAt(app, x, y);
      bool inside = Frame(app.Window).Contains(x, y) && !Native.IsIconic(app.Window);
      if (item != null && plain) {
        if (IsTextTarget(item)) {
          chosen[app.Id] = item.Element;
          if (Native.GetForegroundWindow() == app.Window) {
            // It has the keys already: the field gets them, and the caret goes where the point is.
            try { item.Element.SetFocus(); } catch (InvalidOperationException) { }
            var caret = indexed || item.Secure ? null : TextPlace(item.Element, x, y);
            if (caret != null) { try { caret.Select(); } catch (InvalidOperationException) { } }
          }
          return "background";
        }
        // Chrome and what is built on it, and File Explorer's list, come forward when they are pressed through their accessibility
        // interface, and not for a message.
        if (inside && (IsChromium(hwnd) || (TakesClicks(hwnd) && item.Actions.Contains("select"))) && (!indexed || IsAt(app, item, x, y))) { chosen.Remove(app.Id); Looking(message, app, x, y, () => ClickSent(hwnd, x, y, button, 1, 0)); return "background"; }
        if (PressPattern(item.Element)) { chosen.Remove(app.Id); return "background"; }
      }
      if (inside && TakesClicks(hwnd) && (!indexed || IsAt(app, item, x, y))) {
        var field = left ? TextAt(app, x, y) : null;
        if (field != null) chosen[app.Id] = field.Element; else if (left) chosen.Remove(app.Id);
        Looking(message, app, x, y, () => ClickSent(hwnd, x, y, button, count, hold));
        return "background";
      }
      if (left && hold == 0 && (count == 2 || count == 3) && !indexed) {
        var text = TextAt(app, x, y);
        var range = text == null ? null : TextPlace(text.Element, x, y);
        if (range != null) {
          range.ExpandToEnclosingUnit(count == 2 ? TextUnit.Word : TextUnit.Paragraph);
          range.Select();
          chosen[app.Id] = text.Element;
          return "background";
        }
      }
      if (inside && count == 1 && hold == 0 && (button == "right" || button == "r") && TakesCharacters(hwnd)) { Looking(message, app, x, y, () => ClickSent(hwnd, x, y, button, 1, 0)); return "background"; }
      if (indexed && TakesClicks(hwnd)) throw new DriverError("element_not_in_view", "That element is out of view in " + app.Name + ", or something lies over it. Nothing was done; scroll to it and read the list again.");
      throw NoWay(app, hold > 0 ? "a held click there" : !left ? "a " + (button == "r" ? "right" : button == "m" ? "middle" : button) + " click there" : count > 1 ? "a double click there" : "this click");
    }

    // A drag over a text selects it. Any other can turn into Windows' own drag and drop, which goes by where the real pointer is and
    // lets go there: that is not known beforehand, so it is refused.
    static string Drag(Dictionary<string, object> message, AppInfo app) {
      double x = Number(message, "fromX", 0), y = Number(message, "fromY", 0), toX = Number(message, "toX", 0), toY = Number(message, "toY", 0);
      var text = TextAt(app, x, y);
      if (text != null) {
        TextPatternRange from = TextPlace(text.Element, x, y), to = TextPlace(text.Element, toX, toY);
        if (from != null && to != null) {
          bool ahead = from.CompareEndpoints(TextPatternRangeEndpoint.Start, to, TextPatternRangeEndpoint.Start) <= 0;
          var range = (ahead ? from : to).Clone();
          range.MoveEndpointByRange(TextPatternRangeEndpoint.End, ahead ? to : from, TextPatternRangeEndpoint.Start);
          if (range.CompareEndpoints(TextPatternRangeEndpoint.Start, range, TextPatternRangeEndpoint.End) != 0) {
            var frame = Frame(app.Window);
            Attached.Show(message, app, new PointF((float)(toX - frame.X), (float)(toY - frame.Y)));
            range.Select(); chosen[app.Id] = text.Element; return "background";
          }
        }
      }
      throw NoWay(app, "this drag");
    }

    // The field typing goes to: the one a click chose, else the one the app itself has focused.
    static AutomationElement TypingTarget(AppInfo app) {
      AutomationElement element;
      if (chosen.TryGetValue(app.Id, out element)) {
        try { if (element.Current.ProcessId > 0) return element; } catch (ElementNotAvailableException) { }
        chosen.Remove(app.Id);
      }
      if (Native.GetForegroundWindow() == app.Window) {
        var focused = AutomationElement.FocusedElement;
        if (focused != null && focused.Current.ProcessId == app.Pid) return focused;
      }
      var hwnd = FocusWindow(app);
      return hwnd == IntPtr.Zero ? null : AutomationElement.FromHandle(hwnd);
    }

    static IntPtr FocusWindow(AppInfo app) {
      uint pid; uint thread = Native.GetWindowThreadProcessId(app.Window, out pid);
      var info = new Native.GUITHREADINFO(); info.cbSize = Marshal.SizeOf(info);
      return Native.GetGUIThreadInfo(thread, ref info) ? info.hwndFocus : IntPtr.Zero;
    }

    // Controls that take characters by message whether or not their window is in front.
    static bool TakesCharacters(IntPtr hwnd) {
      if (hwnd == IntPtr.Zero) return false;
      var name = WindowClass(hwnd);
      return name == "Edit" || name.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase) || name.StartsWith("RICHEDIT", StringComparison.OrdinalIgnoreCase) || name == "Scintilla" || name.StartsWith("WindowsForms10.EDIT", StringComparison.OrdinalIgnoreCase);
    }

    static bool Until(Func<bool> done, int ms) {
      var deadline = DateTime.UtcNow.AddMilliseconds(ms);
      while (true) { if (done()) return true; if (DateTime.UtcNow >= deadline) return false; Thread.Sleep(20); }
    }

    // The field's text with `value` put where its caret or selection is. null when that place is not known; the text is
    // then typed in front, where the app itself knows it.
    static string Inserted(AutomationElement element, string before, string value) {
      if (before.Length == 0) return value;
      object pattern;
      if (!element.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) return null;
      try {
        var text = (TextPattern)pattern;
        var selection = text.GetSelection();
        if (selection.Length != 1) return null;
        var lead = text.DocumentRange.Clone();
        lead.MoveEndpointByRange(TextPatternRangeEndpoint.End, selection[0], TextPatternRangeEndpoint.Start);
        int start = (lead.GetText(-1) ?? "").Length, length = (selection[0].GetText(-1) ?? "").Length;
        if (start + length > before.Length || before.Substring(start, length) != (selection[0].GetText(-1) ?? "")) return null;
        return before.Substring(0, start) + value + before.Substring(start + length);
      } catch (InvalidOperationException) { return null; }
    }

    static string Lines(string text) { return text == null ? null : text.Replace("\r\n", "\n").Replace('\r', '\n'); }

    // What the app made of a text it took in the background, where that isn't what was put there; and by app the field a try changed nothing in, with what it held.
    static string holds;
    static readonly Dictionary<string, KeyValuePair<AutomationElement, string>> tried = new Dictionary<string, KeyValuePair<AutomationElement, string>>();
    static void Holds(string now, string wanted) { if (now != null && Lines(now).Trim() != Lines(wanted).Trim()) holds = now; }
    static string Taken(AutomationElement target, string wanted, int length) {
      if (wanted != null && !Until(() => Lines(TextOf(target)) == Lines(wanted), 1000 + length)) Holds(TextOf(target), wanted);
      return "background";
    }
    // The field that hadn't changed has by now: the app was only slow, and typing in front would bring the text twice.
    static bool TakenLate(AppInfo app) {
      KeyValuePair<AutomationElement, string> one;
      if (!tried.TryGetValue(app.Id, out one)) return false;
      tried.Remove(app.Id);
      string now; try { now = TextOf(one.Key); } catch (ElementNotAvailableException) { now = null; }
      if (now == null || now == one.Value) return false;
      holds = now;
      return true;
    }

    // In the background as far as the app takes it there. Any change of the field's text means that it did: only where nothing changed is it typed in front.
    static string TypeText(Dictionary<string, object> message, AppInfo app, string value) {
      if (value.Length == 0) return "background";
      var target = TypingTarget(app);
      RefuseSecure(target);
      // (`keys` is an owner: this was asked before, the background try is behind it.)
      bool asked = KeysOf(message) > 0;
      if (!asked) tried.Remove(app.Id);
      if (target != null && !asked) {
        var hwnd = new IntPtr(target.Current.NativeWindowHandle);
        var before = TextOf(target);
        var wanted = before == null ? null : Inserted(target, before, value);
        if (TakesCharacters(hwnd)) {
          foreach (char ch in value.Replace("\r\n", "\n")) {
            if (Stopped()) return "background";
            Native.PostMessage(hwnd, 0x0102, new IntPtr(ch == '\n' ? '\r' : ch), new IntPtr(1));
          }
          if (before == null || Until(() => TextOf(target) != before, 1500)) return Taken(target, wanted, value.Length);
        }
        object pattern;
        if (wanted != null && target.TryGetCurrentPattern(ValuePattern.Pattern, out pattern) && !((ValuePattern)pattern).Current.IsReadOnly) {
          if (Stopped()) return "background"; // no write begins after a Stop
          ((ValuePattern)pattern).SetValue(wanted);
          if (Until(() => TextOf(target) == wanted, 800)) return "background";
          if (TextOf(target) != before) { Holds(TextOf(target), wanted); return "background"; }
        }
        if (before != null) tried[app.Id] = new KeyValuePair<AutomationElement, string>(target, before);
      }
      NeedKeyboard(message, app);
      if (TakenLate(app)) return "background";
      Foreground(app);
      if (target != null) { try { target.SetFocus(); } catch (InvalidOperationException) { } Thread.Sleep(50); }
      var focused = AutomationElement.FocusedElement;
      RefuseSecure(focused);
      TypeUnicode(value);
      byKeys = true;
      return "foreground";
    }

    // Whether the app was seen to take the paste of this request; null for a request that is none.
    static bool? pasteTaken;
    static string FieldState(AutomationElement field) {
      try {
        object pattern;
        string caret = "";
        if (field.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) {
          var text = (TextPattern)pattern;
          var selection = text.GetSelection();
          if (selection.Length == 1) {
            var lead = text.DocumentRange.Clone();
            lead.MoveEndpointByRange(TextPatternRangeEndpoint.End, selection[0], TextPatternRangeEndpoint.Start);
            caret = (lead.GetText(-1) ?? "").Length + " " + (selection[0].GetText(-1) ?? "").Length + " ";
          }
        }
        var value = TextOf(field);
        return value == null ? null : caret + value;
      } catch (InvalidOperationException) { return null; } catch (ElementNotAvailableException) { return null; } catch (COMException) { return null; }
    }
    // Sends the keys of a paste and waits until the field with the focus has changed. A field that can't be read tells nothing: its app has a second then.
    static void SeeingPaste(Dictionary<string, object> message, Action send) {
      if (!Has(message, "paste")) { send(); return; }
      var field = AutomationElement.FocusedElement;
      var before = field == null ? null : FieldState(field);
      send();
      pasteTaken = false;
      if (before == null) { Hold(1000); return; }
      Until(() => { if (Stopped()) return true; var now = FieldState(field); pasteTaken = now != null && now != before; return pasteTaken.Value; }, 2000);
    }

    static bool Writes(Dictionary<string, object> message) {
      var modifiers = Codes(message, "modifiers"); var keys = Codes(message, "keys");
      if (modifiers.Contains(0x11)) return keys.Contains(0x56);
      if (modifiers.Contains(0x12) || modifiers.Contains(0x5b)) return false;
      return keys.Any(vk => (vk >= 0x30 && vk <= 0x5a) || (vk >= 0x60 && vk <= 0x6f) || vk >= 0xba || vk == 0x20);
    }

    static string PressKey(Dictionary<string, object> message, AppInfo app) {
      var target = TypingTarget(app);
      if (Writes(message)) RefuseSecure(target);
      var modifiers = Codes(message, "modifiers"); var keys = Codes(message, "keys");
      if (target != null && modifiers.Count == 0 && keys.Count == 1 && Number(message, "duration", 0) == 0) {
        var hwnd = new IntPtr(target.Current.NativeWindowHandle);
        if (TakesCharacters(hwnd)) {
          uint scan = Native.MapVirtualKey(keys[0], 0) << 16 | (Extended(keys[0]) ? 1u << 24 : 0u) | 1u;
          if (Stopped()) return "background";
          Native.PostMessage(hwnd, 0x0100, new IntPtr(keys[0]), new IntPtr(unchecked((int)scan)));
          Native.PostMessage(hwnd, 0x0101, new IntPtr(keys[0]), new IntPtr(unchecked((int)(scan | 0xC0000000u))));
          Thread.Sleep(30);
          return "background";
        }
      }
      // The clipboard chords and select-all are messages of their own to a text control.
      if (target != null && modifiers.Count == 1 && modifiers[0] == 0x11 && keys.Count == 1) {
        var hwnd = new IntPtr(target.Current.NativeWindowHandle);
        uint chord = keys[0] == 0x56 ? 0x0302u : keys[0] == 0x43 ? 0x0301u : keys[0] == 0x58 ? 0x0300u : 0u;
        bool all = keys[0] == 0x41;
        if (TakesCharacters(hwnd) && (chord != 0 || all)) {
          IntPtr result;
          if (Stopped()) return "background";
          // (No answer in this time: the app hangs, and may take the paste later or never.)
          if (chord != 0) { if (Native.SendMessageTimeout(hwnd, chord, IntPtr.Zero, IntPtr.Zero, 2, 2000, out result) == IntPtr.Zero && Has(message, "paste")) pasteTaken = false; }
          else if (WindowClass(hwnd) == "Scintilla") Native.SendMessageTimeout(hwnd, 2013, IntPtr.Zero, IntPtr.Zero, 2, 2000, out result);
          else Native.SendMessageTimeout(hwnd, 0x00B1, IntPtr.Zero, new IntPtr(-1), 2, 2000, out result);
          return "background";
        }
      }
      NeedKeyboard(message, app);
      Foreground(app);
      if (chosen.ContainsKey(app.Id) && target != null) { try { target.SetFocus(); } catch (InvalidOperationException) { } Thread.Sleep(50); }
      if (Writes(message)) RefuseSecure(AutomationElement.FocusedElement);
      SeeingPaste(message, () => PressKeys(message, () => Hold((int)Math.Max(20, Math.Min(10, Number(message, "duration", 0)) * 1000))));
      byKeys = !KeepsFront(message);
      return "foreground";
    }

    static string Scroll(Dictionary<string, object> message, AppInfo app) {
      double x = Number(message, "x", 0), y = Number(message, "y", 0), pages = Number(message, "pages", 1);
      var direction = Text(message, "direction");
      bool sideways = direction == "left" || direction == "right", back = direction == "up" || direction == "left";
      List<Published> elements;
      if (!published.TryGetValue(app.Id, out elements)) { Tree(app); elements = published[app.Id]; }
      AutomationElement start = Has(message, "elementIndex") ? ElementAt(app, (int)Number(message, "elementIndex", -1)).Element : null;
      var candidates = new List<AutomationElement>();
      for (var element = start; element != null; element = TreeWalker.ControlViewWalker.GetParent(element)) { candidates.Add(element); if (element.Current.NativeWindowHandle == app.Window.ToInt32()) break; }
      if (start == null) candidates.AddRange(elements.Where(e => e.Bounds.Width > 0 && e.Bounds.Contains(x, y)).OrderBy(e => e.Bounds.Width * e.Bounds.Height).Select(e => e.Element));
      if (start != null) {
        var bounds = start.Current.BoundingRectangle;
        if (!bounds.IsEmpty && bounds.Width > 0) { x = bounds.X + bounds.Width / 2; y = bounds.Y + bounds.Height / 2; }
      }
      // Chrome and what is built on it come forward when they are scrolled through their accessibility interface, and not for a message.
      var there = WindowAt(app, x, y);
      bool inside = Frame(app.Window).Contains(x, y) && !Native.IsIconic(app.Window);
      if (inside && IsChromium(there)) { WheelSent(there, x, y, direction, pages); return "background"; }
      foreach (var element in candidates) {
        object raw;
        if (!element.TryGetCurrentPattern(ScrollPattern.Pattern, out raw)) continue;
        var scroll = (ScrollPattern)raw;
        if (sideways ? !scroll.Current.HorizontallyScrollable : !scroll.Current.VerticallyScrollable) continue;
        double percent = sideways ? scroll.Current.HorizontalScrollPercent : scroll.Current.VerticalScrollPercent, view = sideways ? scroll.Current.HorizontalViewSize : scroll.Current.VerticalViewSize;
        double step = view >= 100 ? 100 : pages * view / (100 - view) * 100, next = Math.Max(0, Math.Min(100, percent + (back ? -step : step)));
        if (sideways) scroll.SetScrollPercent(next, ScrollPattern.NoScroll); else scroll.SetScrollPercent(ScrollPattern.NoScroll, next);
        return "background";
      }
      if (inside && TakesCharacters(there)) { WheelSent(there, x, y, direction, pages); return "background"; }
      throw NoWay(app, "a scroll there");
    }

    static void WheelSent(IntPtr hwnd, double x, double y, string direction, double pages) {
      bool sideways = direction == "left" || direction == "right";
      int notches = (int)Math.Max(1, Math.Min(200, Math.Round(pages * 5))), delta = direction == "up" || direction == "right" ? 120 : -120;
      // The wheel's message says its place on the screen, not in the window.
      var place = new IntPtr(((int)y << 16) | ((int)x & 0xffff));
      for (int i = 0; i < notches && !Stopped(); i++) { Native.PostMessage(hwnd, sideways ? 0x020Eu : 0x020Au, new IntPtr(delta << 16), place); Thread.Sleep(8); }
    }

    static string SetValue(Dictionary<string, object> message, AppInfo app, int index, string value) {
      var item = ElementAt(app, index);
      RefuseSecure(item.Element);
      object pattern;
      if (item.Element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern) && !((ValuePattern)pattern).Current.IsReadOnly) {
        if (Stopped()) return "background";
        ((ValuePattern)pattern).SetValue(value);
        if (!Until(() => (TextOf(item.Element) ?? "").Replace("\r\n", "\n").Replace('\r', '\n').TrimEnd('\n') == value.Replace("\r\n", "\n").TrimEnd('\n'), 1000)) throw new DriverError("not_editable", "Element value did not change");
        return "background";
      }
      if (item.Element.TryGetCurrentPattern(RangeValuePattern.Pattern, out pattern) && !((RangeValuePattern)pattern).Current.IsReadOnly) {
        double number;
        if (!double.TryParse(value, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out number)) throw new DriverError("invalid_argument", "This element takes a number");
        if (Stopped()) return "background";
        ((RangeValuePattern)pattern).SetValue(number);
        return "background";
      }
      var hwnd = new IntPtr(item.Element.Current.NativeWindowHandle);
      if (TakesCharacters(hwnd)) {
        IntPtr result;
        if (Stopped()) return "background";
        Native.SendMessageTimeout(hwnd, 0x00B1, IntPtr.Zero, new IntPtr(-1), 2, 1000, out result); // select all
        chosen[app.Id] = item.Element;
        return TypeText(message, app, value);
      }
      throw new DriverError("not_editable", "Element value is not settable");
    }

    static object SelectText(Dictionary<string, object> message, AppInfo app) {
      var item = ElementAt(app, (int)Number(message, "elementIndex", -1));
      RefuseSecure(item.Element);
      object pattern;
      if (!item.Element.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) throw new DriverError("not_editable", "This element's text cannot be selected");
      var all = ((TextPattern)pattern).DocumentRange;
      var hay = all.GetText(-1) ?? "";
      string needle = Text(message, "text"), prefix = Text(message, "prefix"), suffix = Text(message, "suffix");
      var hits = new List<int>(); int ordinal = 0, wanted = -1;
      for (int at = hay.IndexOf(needle, StringComparison.Ordinal); at >= 0; at = hay.IndexOf(needle, at + 1, StringComparison.Ordinal), ordinal++) {
        if ((prefix.Length == 0 || hay.Substring(0, at).EndsWith(prefix, StringComparison.Ordinal)) && (suffix.Length == 0 || hay.Substring(at + needle.Length).StartsWith(suffix, StringComparison.Ordinal))) { hits.Add(at); wanted = ordinal; }
      }
      if (hits.Count == 0) throw new DriverError("text_not_found", "No match for \"" + needle + "\"");
      if (hits.Count > 1) throw new DriverError("ambiguous_match", "More than one match for \"" + needle + "\"");
      int start = hits[0], end = start + needle.Length, caret = end;
      var mode = Text(message, "selectionType");
      if (mode == "cursor_before") caret = start;
      var hwnd = new IntPtr(item.Element.Current.NativeWindowHandle);
      if (WindowClass(hwnd) == "Edit" || WindowClass(hwnd).StartsWith("WindowsForms10.EDIT", StringComparison.OrdinalIgnoreCase)) {
        // A plain edit control takes the selection as a message, and stays where it is.
        IntPtr result;
        Native.SendMessageTimeout(hwnd, 0x00B1, new IntPtr(mode == "cursor_after" ? end : start), new IntPtr(mode == "cursor_before" ? start : end), 2, 1000, out result);
        chosen[app.Id] = item.Element;
        return Map("start", start, "end", end, "caret", caret, "how", "background");
      }
      var rest = all.Clone(); TextPatternRange found = null;
      for (int i = 0; i <= wanted; i++) {
        found = rest.FindText(needle, false, false);
        if (found == null) throw new DriverError("text_not_found", "No match for \"" + needle + "\"");
        rest.MoveEndpointByRange(TextPatternRangeEndpoint.Start, found, TextPatternRangeEndpoint.Start);
        rest.MoveEndpointByUnit(TextPatternRangeEndpoint.Start, TextUnit.Character, 1);
      }
      if (mode == "cursor_before") found.MoveEndpointByRange(TextPatternRangeEndpoint.End, found, TextPatternRangeEndpoint.Start);
      if (mode == "cursor_after") found.MoveEndpointByRange(TextPatternRangeEndpoint.Start, found, TextPatternRangeEndpoint.End);
      found.Select();
      chosen[app.Id] = item.Element;
      return Map("start", start, "end", end, "caret", caret, "how", "background");
    }

    static string Secondary(AppInfo app, int index, string action) {
      var element = ElementAt(app, index).Element;
      object pattern;
      if (action == "press" && element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) { ((InvokePattern)pattern).Invoke(); return "background"; }
      if (action == "toggle" && element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) { ((TogglePattern)pattern).Toggle(); return "background"; }
      if (action == "select" && element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) { ((SelectionItemPattern)pattern).Select(); return "background"; }
      if ((action == "expand" || action == "collapse") && element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern)) { if (action == "expand") ((ExpandCollapsePattern)pattern).Expand(); else ((ExpandCollapsePattern)pattern).Collapse(); return "background"; }
      if (action == "scroll to visible" && element.TryGetCurrentPattern(ScrollItemPattern.Pattern, out pattern)) { ((ScrollItemPattern)pattern).ScrollIntoView(); return "background"; }
      if ((action == "increment" || action == "decrement") && element.TryGetCurrentPattern(RangeValuePattern.Pattern, out pattern)) {
        var range = (RangeValuePattern)pattern; double step = range.Current.SmallChange > 0 ? range.Current.SmallChange : 1;
        range.SetValue(Math.Max(range.Current.Minimum, Math.Min(range.Current.Maximum, range.Current.Value + (action == "increment" ? step : -step))));
        return "background";
      }
      throw new DriverError("unknown_action", "Element " + index + " does not offer " + action);
    }

    // ---- clipboard

    // All that the person's clipboard held when it was last asked for, under the number the answer gave it: a picture or files come back whole after a
    // paste. Let go of once it is back there.
    // (The numbers begin at the time, so that one an earlier driver gave means nothing here.)
    static Forms.DataObject kept;
    static int keptNumber = (int)(DateTime.UtcNow - new DateTime(2020, 1, 1)).TotalSeconds;
    /// The clipboard's count after the script's own text was put there, and that text's forms beside the plain one.
    static uint ownClipboard;
    static string[] ownForms = { };
    static readonly string[] PlainForms = { "Text", "UnicodeText", "OEMText", "System.String", "Locale" };
    static string[] MoreForms() {
      return (string[])Retry(() => { var there = Forms.Clipboard.GetDataObject(); return there == null ? new string[0] : there.GetFormats(false).Where(form => !PlainForms.Contains(form)).ToArray(); });
    }
    static void Keep() {
      keptNumber++;
      kept = new Forms.DataObject();
      var from = Forms.Clipboard.GetDataObject();
      if (from == null) return;
      var formats = from.GetFormats(false);
      foreach (var format in formats) {
        // (Drawings of the old kind are made anew for each asker, and some programs never finish one. Their other forms are kept.)
        if (format == Forms.DataFormats.EnhancedMetafile || format == Forms.DataFormats.MetafilePict) continue;
        try { var value = from.GetData(format, false); if (value != null) kept.SetData(format, false, value); } catch (Exception) { }
      }
      if (formats.Length > 0 && kept.GetFormats(false).Length == 0) throw new DriverError("clipboard_unavailable", "What the person has copied can't be read now, and a paste would lose it. Nothing was pasted; type the text instead.");
    }
    static object PutBack() {
      return Retry(() => {
        if (kept != null) { if (kept.GetFormats(false).Length == 0) Forms.Clipboard.Clear(); else Forms.Clipboard.SetDataObject(kept, true); }
        kept = null;
        return Map("ok", true, "put", "whole");
      });
    }

    // What stands on the clipboard where the script's own text was put: "own", that text, also when a program wrote it there anew in the same forms; "left", the
    // same words with more to them, as somebody copied them; "newer", something else. What the person copied before goes back over the first alone.
    static string ClipboardSince(string over) {
      if (ownClipboard != 0 && Native.GetClipboardSequenceNumber() == ownClipboard) return "own";
      if ((string)Retry(() => Forms.Clipboard.ContainsText() ? Forms.Clipboard.GetText() : "") != over) return "newer";
      return ownClipboard == 0 || MoreForms().All(form => ownForms.Contains(form)) ? "own" : "left";
    }

    // What came of it is in `put`: "whole"; "part" when only the text of what the person had copied is still known here; "newer" or "left" when nothing was put
    // back (`ClipboardSince`).
    static object SetClipboard(Dictionary<string, object> message) {
      var there = Has(message, "over") ? ClipboardSince(Text(message, "over")) : "own";
      if (there != "own") {
        // (Only the copy that was meant is let go of.)
        if (Has(message, "kept") && (int)Number(message, "kept", 0) == keptNumber) kept = null;
        return Map("ok", true, "put", there);
      }
      if (Has(message, "kept") && (int)Number(message, "kept", 0) == keptNumber) return PutBack();
      ClipboardSet(Text(message, "text"), Text(message, "html"));
      ownForms = MoreForms();
      ownClipboard = Native.GetClipboardSequenceNumber();
      object rich;
      return Map("ok", true, "put", message.TryGetValue("rich", out rich) && rich is bool && (bool)rich ? "part" : "whole");
    }

    static object ClipboardGet() {
      Retry(() => { Keep(); return null; });
      return Retry(() => Map("kept", keptNumber, "rich", kept.GetFormats(false).Any(form => !PlainForms.Contains(form)), "text", Forms.Clipboard.ContainsText() ? Forms.Clipboard.GetText() : "", "html", Forms.Clipboard.ContainsText(Forms.TextDataFormat.Html) ? Fragment(Forms.Clipboard.GetText(Forms.TextDataFormat.Html)) : "", "markdown", "", "format", "text"));
    }

    static string Fragment(string html) {
      int start = html.IndexOf("<!--StartFragment-->", StringComparison.Ordinal), end = html.IndexOf("<!--EndFragment-->", StringComparison.Ordinal);
      return start >= 0 && end > start ? html.Substring(start + 20, end - start - 20) : "";
    }

    static object ClipboardSet(string text, string html) {
      return Retry(() => {
        if (text.Length == 0 && html.Length == 0) { Forms.Clipboard.Clear(); return Map("ok", true); }
        var data = new Forms.DataObject();
        if (text.Length > 0) data.SetText(text, Forms.TextDataFormat.UnicodeText);
        if (html.Length > 0) data.SetData(Forms.DataFormats.Html, new MemoryStream(Encoding.UTF8.GetBytes(HtmlFormat(html))));
        Forms.Clipboard.SetDataObject(data, true);
        return Map("ok", true);
      });
    }

    static string HtmlFormat(string html) {
      const string head = "Version:0.9\r\nStartHTML:{0:D10}\r\nEndHTML:{1:D10}\r\nStartFragment:{2:D10}\r\nEndFragment:{3:D10}\r\n";
      const string open = "<html><body><!--StartFragment-->", close = "<!--EndFragment--></body></html>";
      int size = string.Format(head, 0, 0, 0, 0).Length, from = size + open.Length, to = from + Encoding.UTF8.GetByteCount(html);
      return string.Format(head, size, to + close.Length, from, to) + open + html + close;
    }

    static object Retry(Func<object> body) {
      for (int turn = 0; ; turn++) {
        try { return body(); } catch (ExternalException) { if (turn >= 10) throw new DriverError("clipboard_unavailable", "Another app holds the clipboard"); Thread.Sleep(50); }
      }
    }

    // ---- foreground mode on one window (src/screen-window.mjs)

    static readonly uint ownPid = Native.GetCurrentProcessId();

    static Rectangle Box(IntPtr hwnd) { var f = Frame(hwnd); return new Rectangle((int)f.X, (int)f.Y, (int)f.Width, (int)f.Height); }
    static Dictionary<string, object> Rect(Rectangle box) { return Map("x", box.X, "y", box.Y, "width", box.Width, "height", box.Height); }
    static bool Shown(IntPtr hwnd) { return Native.IsWindowVisible(hwnd) && !Native.IsIconic(hwnd) && !Cloaked(hwnd); }
    static bool OnTop(IntPtr hwnd) { return (Native.GetWindowLong(hwnd, -20) & 0x8) != 0; }

    // What is shown, the front one first, without the windows this driver draws itself.
    static List<IntPtr> Stack() {
      var found = new List<IntPtr>();
      Native.EnumWindows((hwnd, data) => {
        if (Shown(hwnd) && PidOf(hwnd) != ownPid) { var box = Box(hwnd); if (box.Width >= 4 && box.Height >= 4) found.Add(hwnd); }
        return true;
      }, IntPtr.Zero);
      return found;
    }

    // A menu, a dialog or a popup of the app, and no window somebody would name.
    static bool Belongs(IntPtr hwnd) { return !IsAppWindow(hwnd) || Native.GetWindow(hwnd, 4) != IntPtr.Zero; }

    // What lies over a window: what of its app belongs to it, and everything else. False where it isn't on the screen.
    static bool Around(IntPtr target, List<IntPtr> parts, List<IntPtr> above) {
      var stack = Stack(); int at = stack.IndexOf(target);
      if (at < 0) return false;
      var pid = PidOf(target);
      foreach (var hwnd in stack.Take(at)) {
        // What is drawn over others and lets every press through covers nothing.
        if ((Native.GetWindowLong(hwnd, -20) & 0x20) != 0) continue;
        if (PidOf(hwnd) == pid && Belongs(hwnd)) parts.Add(hwnd); else above.Add(hwnd);
      }
      return true;
    }

    static IntPtr WindowOf(Dictionary<string, object> message, string key) { return new IntPtr((long)Number(message, key, 0)); }

    static object ScreenWindow(Dictionary<string, object> message) {
      var pid = (uint)Number(message, "pid", 0);
      var app = pid != 0 ? Windows().FirstOrDefault(a => a.Pid == pid) : Running(Text(message, "query"));
      if (app == null) return Map("app", null, "windows", new object[0], "now", null);
      var target = WindowOf(message, "window");
      if (Has(message, "front") && (bool)message["front"]) {
        LeaveToPerson();
        ToFront(target);
        if (Native.GetForegroundWindow() != target && Native.GetWindow(Native.GetForegroundWindow(), 4) != target) throw new DriverError("not_in_front", "Windows did not let " + app.Name + " come to the front. Nothing was done.");
        personWindow = IntPtr.Zero;
        // One that has the keys may still lie under a window that took none. Being on top for a moment is the way over it that Windows lets another program take.
        if (!OnTop(target)) foreach (int after in new[] { -1, -2 }) Native.SetWindowPos(target, new IntPtr(after), 0, 0, 0, 0, 0x1u | 0x2u | 0x10u);
      }
      var front = Native.GetForegroundWindow();
      // Those on another desktop are cloaked, and no app windows to the rest of this driver.
      var named = new List<IntPtr>();
      Native.EnumWindows((hwnd, data) => {
        int cloaked; bool away = Native.DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && (cloaked & 2) != 0;
        if (Native.IsWindowVisible(hwnd) && (IsAppWindow(hwnd) || (away && WindowText(hwnd).Length > 0 && (Native.GetWindowLong(hwnd, -20) & 0x80) == 0)) && Native.GetWindow(hwnd, 4) == IntPtr.Zero && AppOf(hwnd).Pid == app.Pid) named.Add(hwnd);
        return true;
      }, IntPtr.Zero);
      if (named.Count == 0) named.Add(app.Window);
      var windows = named.Select(hwnd => (object)Map("id", hwnd.ToInt64(), "title", WindowText(hwnd), "state", Native.IsIconic(hwnd) ? "minimized" : Cloaked(hwnd) ? "elsewhere" : "open", "main", hwnd == front)).ToArray();
      var said = Map("app", Public(app), "windows", windows, "now", null);
      var parts = new List<IntPtr>(); var above = new List<IntPtr>();
      if (target == IntPtr.Zero || !Around(target, parts, above)) return said;
      var box = Box(target); bool top = OnTop(target), full = false;
      foreach (var screen in Forms.Screen.AllScreens) full = full || (box.Contains(screen.Bounds) && (Native.GetWindowLong(target, -16) & 0xC00000) != 0xC00000);
      var covers = above.Select(hwnd => {
        var one = Rect(Box(hwnd)); var owner = AppOf(hwnd);
        one["id"] = hwnd.ToInt64(); one["app"] = Public(owner); one["stays"] = OnTop(hwnd) && !top; one["sign"] = false;
        one["prompt"] = Prompts.Contains(Path.GetFileNameWithoutExtension(owner.Path).ToLowerInvariant());
        return one;
      }).ToList();
      var sign = Pill.Where();
      if (!sign.IsEmpty) { var one = Rect(sign); one["id"] = 0; one["app"] = null; one["stays"] = true; one["sign"] = true; one["prompt"] = false; covers.Add(one); }
      var now = Rect(box);
      now["id"] = target.ToInt64(); now["title"] = WindowText(target); now["front"] = front == target || parts.Contains(front); now["fullScreen"] = full;
      now["movable"] = !full && !Native.IsZoomed(target); now["resizable"] = !full && !Native.IsZoomed(target) && (Native.GetWindowLong(target, -16) & 0x40000) != 0;
      now["parts"] = parts.Select(hwnd => { var one = Rect(Box(hwnd)); one["id"] = hwnd.ToInt64(); return (object)one; }).ToArray();
      now["above"] = covers.Cast<object>().ToArray();
      said["now"] = now;
      return said;
    }
    // The programs that show Windows' own permission and password windows (src/app-rules.mjs holds the rule).
    static readonly HashSet<string> Prompts = new HashSet<string> { "consent", "credentialuibroker", "logonui", "lockapp" };

    static object PlaceWindow(Dictionary<string, object> message) {
      if (!(Has(message, "back") && (bool)message["back"])) LeaveToPerson();
      var target = WindowOf(message, "window");
      if (!Native.IsWindow(target)) throw WindowChanged();
      // The frame that is seen lies inside of the one that Windows moves.
      Native.RECT outer; Native.GetWindowRect(target, out outer); var seen = Box(target);
      int left = seen.X - outer.Left, top = seen.Y - outer.Top, wide = outer.Right - outer.Left - seen.Width, high = outer.Bottom - outer.Top - seen.Height;
      Native.SetWindowPos(target, IntPtr.Zero, (int)Number(message, "x", 0) - left, (int)Number(message, "y", 0) - top, (int)Number(message, "width", 0) + wide, (int)Number(message, "height", 0) + high, 0x4u | 0x10u | 0x200u);
      var last = Box(target);
      for (int same = 0, i = 0; same < 3 && i < 40; i++) { Thread.Sleep(20); var box = Box(target); same = box == last ? same + 1 : 0; last = box; }
      return Rect(last);
    }

    // Whose window takes a press at this place, and whether it is this one or something of it.
    static AppInfo Hit(double x, double y, IntPtr target, out bool part) {
      var parts = new List<IntPtr>(); part = false;
      var hwnd = Native.WindowFromPoint(new Native.POINT { X = (int)Math.Floor(x), Y = (int)Math.Floor(y) });
      if (hwnd == IntPtr.Zero || !Around(target, parts, new List<IntPtr>())) return null;
      var top = Native.GetAncestor(hwnd, 2);
      part = top == target || parts.Contains(top);
      return AppOf(part ? target : top);
    }

    // The message's places where the window is now, once nothing else takes a press there and the window has the keys for typing.
    static void AimInWindow(Dictionary<string, object> message, bool onKeys) {
      if (!Has(message, "inWindow")) return;
      var window = (Dictionary<string, object>)message["inWindow"]; var target = WindowOf(window, "id"); var box = Box(target);
      var parts = new List<IntPtr>();
      if (!Around(target, parts, new List<IntPtr>()) || box.Width != Number(window, "width", -1) || box.Height != Number(window, "height", -1)) throw WindowChanged();
      if (onKeys) {
        var front = Native.GetForegroundWindow();
        if (front != target && !parts.Contains(front)) throw new DriverError("front_changed", "Another window is in front now. Nothing was done. Attach the window again to bring it to the front.");
        return;
      }
      var places = new List<double[]>();
      foreach (var pair in new[] { new[] { "x", "y" }, new[] { "toX", "toY" } }) {
        if (!Has(message, pair[0])) continue;
        message[pair[0]] = Number(message, pair[0], 0) + box.X - Number(window, "x", 0);
        message[pair[1]] = Number(message, pair[1], 0) + box.Y - Number(window, "y", 0);
        places.Add(new[] { Number(message, pair[0], 0), Number(message, pair[1], 0) });
      }
      Pill.StandClear(places.ToArray());
      foreach (var place in places) {
        bool part; var there = Hit(place[0], place[1], target, out part);
        if (!part) throw new DriverError("front_changed", (there == null ? "Something else" : there.Name) + " covers that place now. Nothing was done. Look again.");
      }
    }

    // The window as it draws itself, whatever covers it.
    static Bitmap Drawn(IntPtr hwnd, Rectangle box, bool open) {
      Native.RECT outer; Native.GetWindowRect(hwnd, out outer);
      var part = new Bitmap(box.Width, box.Height, PixelFormat.Format24bppRgb);
      using (var graphics = Graphics.FromImage(part)) {
        bool drawn = false;
        if (WindowClass(hwnd) != "#32768") using (var whole = new Bitmap(Math.Max(1, outer.Right - outer.Left), Math.Max(1, outer.Bottom - outer.Top), PixelFormat.Format32bppRgb)) {
          using (var inner = Graphics.FromImage(whole)) { var hdc = inner.GetHdc(); drawn = Native.PrintWindow(hwnd, hdc, 2); inner.ReleaseHdc(hdc); }
          // Some games hand Windows an empty picture of themselves.
          if (drawn && !(open && OneColor(whole))) graphics.DrawImageUnscaled(whole, outer.Left - box.X, outer.Top - box.Y); else drawn = false;
        }
        // An open menu lies over everything: the screen has it.
        if (!drawn) graphics.CopyFromScreen(box.X, box.Y, 0, 0, box.Size);
      }
      return part;
    }

    static bool OneColor(Bitmap picture) {
      var first = picture.GetPixel(picture.Width / 2, picture.Height / 2);
      for (int i = 1; i < 24; i++) for (int j = 1; j < 24; j++) if (picture.GetPixel(picture.Width * i / 24, picture.Height * j / 24) != first) return false;
      return true;
    }

    static object WindowPicture(Dictionary<string, object> message) {
      var place = (Dictionary<string, object>)message["display"]; var area = (Dictionary<string, object>)place["area"]; var expected = (Dictionary<string, object>)message["window"];
      var windows = new List<IntPtr>(); foreach (var one in (IEnumerable)message["windows"]) windows.Add(new IntPtr(Convert.ToInt64(one)));
      int width = (int)Number(area, "width", 0), height = (int)Number(area, "height", 0);
      int left = (int)(Number(place, "x", 0) + Number(area, "x", 0)), top = (int)(Number(place, "y", 0) + Number(area, "y", 0));
      var changed = Map("changed", true); var before = windows.Select(Box).ToArray(); var together = windows.Count > 1;
      if (!windows.All(Shown) || before[0].Width != Number(expected, "width", -1) || before[0].Height != Number(expected, "height", -1)
          || (together && (before[0].X != Number(expected, "x", 0) || before[0].Y != Number(expected, "y", 0)))) return changed;
      if (!together) { left = before[0].X; top = before[0].Y; }
      var above = new List<IntPtr>(); if (!Around(windows[0], new List<IntPtr>(), above)) return changed;
      using (var picture = new Bitmap(width, height, PixelFormat.Format24bppRgb)) {
        using (var graphics = Graphics.FromImage(picture)) {
          graphics.Clear(Color.Black);
          // The front one is painted last.
          var stack = Stack();
          foreach (var hwnd in windows.OrderByDescending(one => stack.IndexOf(one))) {
            var box = before[windows.IndexOf(hwnd)];
            using (var part = Drawn(hwnd, box, !above.Any(one => Box(one).IntersectsWith(box)))) graphics.DrawImageUnscaled(part, box.X - left, box.Y - top);
          }
        }
        if (!windows.All(Shown)) return changed;
        var after = windows.Select(Box).ToArray();
        if (together ? !after.SequenceEqual(before) : after[0].Size != before[0].Size) return changed;
        picture.Save(Text(message, "path"), ImageFormat.Png);
      }
      return Map("path", Text(message, "path"), "width", width, "height", height, "fileWritten", true, "area", true);
    }

    // ---- foreground mode: no app attached

    static object Rect(System.Windows.Rect rect) { return Map("x", (int)rect.X, "y", (int)rect.Y, "width", (int)rect.Width, "height", (int)rect.Height); }

    static AppInfo Front() { var hwnd = Native.GetForegroundWindow(); return hwnd == IntPtr.Zero ? null : AppOf(hwnd); }

    static AppInfo AppAt(double x, double y) {
      var hwnd = Native.WindowFromPoint(new Native.POINT { X = (int)x, Y = (int)y });
      return hwnd == IntPtr.Zero ? null : AppOf(Native.GetAncestor(hwnd, 2));
    }

    static object ScreenInfo() {
      var displays = new List<object>();
      foreach (var screen in Forms.Screen.AllScreens) displays.Add(Map("id", screen.DeviceName, "x", screen.Bounds.X, "y", screen.Bounds.Y, "width", screen.Bounds.Width, "height", screen.Bounds.Height, "main", screen.Primary, "work", Rect(screen.WorkingArea)));
      var front = Front();
      Dictionary<string, object> shown = null;
      if (front != null) { shown = Public(front); shown["window"] = Rect(Frame(front.Window)); }
      return Map("displays", displays, "front", shown);
    }

    static void CheckDisplay(Dictionary<string, object> place) {
      foreach (var screen in Forms.Screen.AllScreens) {
        var b = screen.Bounds;
        if (Same(screen.DeviceName, Text(place, "id")) && b.X == Number(place, "x", 0) && b.Y == Number(place, "y", 0)
            && b.Width == Number(place, "width", 0) && b.Height == Number(place, "height", 0)) return;
      }
      throw new DriverError("display_changed", "Display changed. Look at the screen again.");
    }

    static object ScreenPicture(Dictionary<string, object> message) {
      var place = (Dictionary<string, object>)message["display"]; var path = Text(message, "path");
      CheckDisplay(place);
      if (Has(message, "windows")) return WindowPicture(message);
      var cropped = Has(place, "area");
      var area = cropped ? (Dictionary<string, object>)place["area"] : place;
      int width = (int)Number(area, "width", 0), height = (int)Number(area, "height", 0);
      int x = (int)Number(place, "x", 0) + (cropped ? (int)Number(area, "x", 0) : 0);
      int y = (int)Number(place, "y", 0) + (cropped ? (int)Number(area, "y", 0) : 0);
      using (var picture = new Bitmap(width, height, PixelFormat.Format24bppRgb)) {
        using (var graphics = Graphics.FromImage(picture)) graphics.CopyFromScreen(x, y, 0, 0, new Size(width, height));
        picture.Save(path, ImageFormat.Png);
      }
      return Map("path", path, "width", width, "height", height, "fileWritten", true, "area", cropped);
    }

    static object ScreenInput(Dictionary<string, object> message) {
      var kind = Text(message, "kind");
      bool onKeys = kind == "typeText" || kind == "pressKey", inWindow = Has(message, "inWindow");
      LeaveToPerson();
      AimInWindow(message, onKeys);
      double x = Number(message, "x", 0), y = Number(message, "y", 0);
      if (inWindow) { } else if (kind == "drag") Pill.StandClear(new[] { x, y }, new[] { Number(message, "toX", 0), Number(message, "toY", 0) }); else if (!onKeys) Pill.StandClear(new[] { x, y });
      if (Has(message, "display")) CheckDisplay((Dictionary<string, object>)message["display"]);
      var there = onKeys ? Front() : inWindow ? AppOf(WindowOf((Dictionary<string, object>)message["inWindow"], "id")) : AppAt(x, y);
      if (Has(message, "expect") && (there == null || !Same(there.Id, Text(message, "expect")))) throw new DriverError("front_changed", "Another app is there now. Nothing was done; look at the screen again.");
      if (Has(message, "windowRef")) {
        var front = Front();
        if (front == null) throw WindowChanged();
        AimAtWindow(message, front);
      }
      if (kind == "typeText" || (kind == "pressKey" && Writes(message))) RefuseSecure(AutomationElement.FocusedElement);
      if (kind == "move") MoveTo(x, y);
      else if (kind == "click") ClickReal(message, x, y);
      else if (kind == "drag") DragReal(x, y, Number(message, "toX", 0), Number(message, "toY", 0));
      else if (kind == "scroll") WheelReal(x, y, Text(message, "direction"), Number(message, "pages", 1));
      else if (kind == "typeText") TypeUnicode(Text(message, "text"));
      else if (kind == "pressKey") SeeingPaste(message, () => PressKeys(message, () => Hold((int)Math.Max(20, Math.Min(10, Number(message, "duration", 0)) * 1000))));
      else throw new DriverError("unknown_command", "Unknown screen input " + kind);
      return pasteTaken == null ? Map("ok", true, "how", "foreground") : Map("ok", true, "how", "foreground", "taken", pasteTaken.Value);
    }

    static bool Loading(AppInfo app) {
      List<Published> elements;
      return published.TryGetValue(app.Id, out elements) && elements.Any(e => { try { return e.Role == "ProgressBar" && !e.Element.Current.IsOffscreen; } catch (ElementNotAvailableException) { return false; } });
    }

    static object Done(string how) {
      var done = answered == null ? Map("ok", true, "how", how) : Map("ok", true, "how", how, "changed", answered.Value);
      if (pasteTaken != null) done["taken"] = pasteTaken.Value;
      if (holds != null) done["holds"] = holds.Length > 2000 ? holds.Substring(0, 2000) : holds;
      return done;
    }

    // Some apps come to the front by themselves when their accessibility interface is used. The person's window goes
    // straight back in front, and the reply says it happened.
    static object Act(Dictionary<string, object> message, AppInfo app, Func<string> body) {
      var before = Native.GetForegroundWindow();
      if (before == app.Window) LeaveToPerson(); // the person may be working in this very app
      if (Text(message, "cmd") != "click") Attached.Show(message, app);
      answered = null; holds = null;
      var how = body();
      if (how != "background" || before == app.Window || before == IntPtr.Zero || PidOf(before) == app.Pid) return Done(how);
      if (!Until(() => PidOf(Native.GetForegroundWindow()) == app.Pid, 200)) return Done(how);
      ToFront(before);
      return Done("brief");
    }

    static object Handle(Dictionary<string, object> message) {
      if (Stopped()) throw new DriverError("stopped", "The call was stopped.");
      pasteTaken = null;
      var cmd = Text(message, "cmd"); var query = Text(message, "query");
      int index = (int)Number(message, "elementIndex", -1);
      switch (cmd) {
        case "ping": return Map("platform", "windows");
        case "list_apps": return Map("apps", ListApps());
        case "identify_app": return Map("app", Identify(query));
        case "app_icon": return Map("png", AppIcon(query));
        case "lookup_running": { var app = Running(query); return Map("app", app == null ? null : Public(app)); }
        case "app_terminated": return Map("terminated", Running(query) == null);
        case "ensure_app": {
          // An act on an app that was read and has quit since says so; it does not open it again.
          object launch;
          if (message.TryGetValue("launch", out launch) && launch is bool && !(bool)launch && !IsRunning(query)) {
            var known = Known(query);
            throw new DriverError("app_not_running", (known == null ? query : known.Name) + " is not running, so nothing was done. Reading it again opens it.");
          }
          Attached.Show(message);
          return Map("app", Public(Resolve(query, true)));
        }
        case "pointer": Attached.Show(message); return Map();
        case "pointer_picture": return Attached.Picture(message);
        case "tree": { var app = Resolve(query, true); var tree = Tree(app); numbered[app.Id] = published[app.Id]; Attached.Show(message, app); return Map("snapshot", tree); }
        case "screenshot": { var app = Resolve(query, true); var shot = Screenshot(app, Text(message, "path")); Attached.Show(message, app); return shot; }
        case "click": { var app = PointerApp(message, query); return Act(message, app, () => Click(message, app)); }
        case "drag": { var app = PointerApp(message, query); return Act(message, app, () => Drag(message, app)); }
        case "scroll": { var app = PointerApp(message, query); return Act(message, app, () => Scroll(message, app)); }
        case "type_text": { var app = Resolve(query, true); return Act(message, app, () => TypeText(message, app, Text(message, "text"))); }
        case "press_key": { var app = Resolve(query, true); return Act(message, app, () => PressKey(message, app)); }
        case "set_value": { var app = Resolve(query, true); return Act(message, app, () => SetValue(message, app, index, Text(message, "value"))); }
        case "select_text": {
          var app = Resolve(query, true); Dictionary<string, object> selected = null;
          var done = (Dictionary<string, object>)Act(message, app, () => { selected = (Dictionary<string, object>)SelectText(message, app); return "background"; });
          selected["how"] = done["how"];
          return selected;
        }
        case "secondary": { var app = Resolve(query, true); return Act(message, app, () => Secondary(app, index, Text(message, "action"))); }
        case "clipboard_get": return ClipboardGet();
        case "clipboard_set": return SetClipboard(message);
        case "is_loading": { var app = Running(query); return Map("loading", app != null && Loading(app)); }
        case "stop_act": lock (stoppedActs) stoppedActs.ExceptWith(ActsOf(message)); return Map("ok", true);
        case "release_keys": ReleaseKeys(); GiveBack(); return Map("ok", true);
        case "person_idle": {
          var info = new Native.LASTINPUTINFO { cbSize = 8 };
          return Map("seconds", Native.GetLastInputInfo(ref info) ? (object)(MsSince(unchecked((int)info.dwTime)) / 1000.0) : null);
        }
        case "cursor": { Native.POINT point; Native.GetCursorPos(out point); return Map("X", point.X, "Y", point.Y); }
        case "screen_info": return ScreenInfo();
        case "pill": return SignIs(message);
        case "pill_card": Pill.CardIs(CardOf(message)); return Map();
        case "pill_picture": Pill.Picture(Text(message, "path")); return Map();
        case "screen_app_at": Pill.StandClear(new[] { Number(message, "x", 0), Number(message, "y", 0) }); if (Has(message, "inWindow")) { bool part; var hit = Hit(Number(message, "x", 0), Number(message, "y", 0), WindowOf((Dictionary<string, object>)message["inWindow"], "id"), out part); return Map("app", hit == null ? null : Public(hit), "part", part); }
          { var app = AppAt(Number(message, "x", 0), Number(message, "y", 0)); return Map("app", app == null ? null : Public(app)); }
        case "screen_window": return ScreenWindow(message);
        case "screen_window_place": return PlaceWindow(message);
        case "screen_picture": return ScreenPicture(message);
        case "screen_input": try { return ScreenInput(message); } finally { Pill.Back(); }
        default: throw new DriverError("unknown_command", "Unknown command " + cmd);
      }
    }
  }
}
