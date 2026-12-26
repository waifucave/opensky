// Mouse messages posted to one window, with the pointer left where it is, for measure.mjs. Prints JSON.
//   send.exe click|double|right|wheel|drag <window> inner|top <screen x> <screen y> [<to x> <to y>]
//   send.exe state <window>     what a text control in it says of its selection and place, and the menus that are open
//   send.exe find <title part>  the window with that in its title
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Send {
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  delegate bool Each(IntPtr hwnd, IntPtr data);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Each each, IntPtr data);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern IntPtr RealChildWindowFromPoint(IntPtr parent, POINT point);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr hwnd, ref POINT point);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);

  static string Words(IntPtr hwnd, bool name) { var text = new StringBuilder(512); if (name) GetClassName(hwnd, text, 512); else GetWindowText(hwnd, text, 512); return text.ToString(); }
  static string Quoted(string text) { return "\"" + text.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " ") + "\""; }
  static long Ask(IntPtr hwnd, uint msg) { IntPtr result; SendMessageTimeout(hwnd, msg, IntPtr.Zero, IntPtr.Zero, 2, 2000, out result); return result.ToInt64(); }

  static void Main(string[] args) {
    SetProcessDPIAware();
    POINT mouse; GetCursorPos(out mouse);
    if (args[0] == "find") {
      long found = 0; EnumWindows((hwnd, _) => { if (IsWindowVisible(hwnd) && Words(hwnd, false).Contains(args[1])) { found = hwnd.ToInt64(); return false; } return true; }, IntPtr.Zero);
      Console.WriteLine("{\"window\":" + found + "}"); return;
    }
    var top = new IntPtr(long.Parse(args[1]));
    if (args[0] == "state") {
      var texts = new List<string>(); var menus = new List<string>();
      EnumChildWindows(top, (hwnd, _) => { var name = Words(hwnd, true); if (name == "Edit" || name.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase)) texts.Add("[" + (Ask(hwnd, 0x00B0) & 0xffff) + "," + (Ask(hwnd, 0x00B0) >> 16 & 0xffff) + "," + Ask(hwnd, 0x00CE) + "]"); return true; }, IntPtr.Zero);
      EnumWindows((hwnd, _) => { var name = Words(hwnd, true); if (IsWindowVisible(hwnd) && (name == "#32768" || name.Contains("Popup") || name.Contains("DropDown"))) menus.Add(Quoted(name)); return true; }, IntPtr.Zero);
      Console.WriteLine("{\"title\":" + Quoted(Words(top, false)) + ",\"texts\":[" + string.Join(",", texts) + "],\"menus\":[" + string.Join(",", menus) + "],\"front\":" + Quoted(Words(GetForegroundWindow(), false)) + ",\"pointer\":\"" + mouse.X + "," + mouse.Y + "\"}");
      return;
    }
    int x = (int)double.Parse(args[3]), y = (int)double.Parse(args[4]);
    var target = top;
    while (args[2] == "inner") {
      var at = new POINT { X = x, Y = y }; ScreenToClient(target, ref at);
      var child = RealChildWindowFromPoint(target, at);
      if (child == IntPtr.Zero || child == target) break;
      target = child;
    }
    Func<int, int, IntPtr> place = (a, b) => { var at = new POINT { X = a, Y = b }; ScreenToClient(target, ref at); return new IntPtr((at.Y << 16) | (at.X & 0xffff)); };
    Action<uint, int, IntPtr> post = (msg, w, l) => { PostMessage(target, msg, new IntPtr(w), l); Thread.Sleep(20); };
    post(0x0200, 0, place(x, y));
    if (args[0] == "click" || args[0] == "double") { post(0x0201, 1, place(x, y)); post(0x0202, 0, place(x, y)); }
    if (args[0] == "double") { post(0x0203, 1, place(x, y)); post(0x0202, 0, place(x, y)); }
    if (args[0] == "right") { post(0x0204, 2, place(x, y)); post(0x0205, 0, place(x, y)); }
    if (args[0] == "wheel") for (int i = 0; i < 5; i++) post(0x020A, unchecked((int)0xff880000), new IntPtr((y << 16) | (x & 0xffff)));
    if (args[0] == "drag") {
      int toX = (int)double.Parse(args[5]), toY = (int)double.Parse(args[6]);
      post(0x0201, 1, place(x, y));
      for (int step = 1; step <= 8; step++) post(0x0200, 1, place(x + (toX - x) * step / 8, y + (toY - y) * step / 8));
      post(0x0202, 0, place(toX, toY));
    }
    Console.WriteLine("{\"window\":" + target.ToInt64() + ",\"class\":" + Quoted(Words(target, true)) + "}");
  }
}
