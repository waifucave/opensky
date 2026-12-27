"""Mouse events sent to one X11 window, with the pointer left where it is, for measure.mjs. Prints JSON.
  send.py click|double|right|wheel|drag <window> <x> <y> [<to x> <to y>]   places are in that window
  send.py state <pid>                                                     what its accessibility interface says now"""
import ctypes
import json
import subprocess
import sys
import time

L, I, U = ctypes.c_ulong, ctypes.c_int, ctypes.c_uint


class Button(ctypes.Structure):  # XMotionEvent has the same layout; `button` is its is_hint
    _fields_ = [("type", I), ("serial", L), ("send_event", I), ("display", ctypes.c_void_p), ("window", L), ("root", L), ("subwindow", L), ("time", L),
                ("x", I), ("y", I), ("x_root", I), ("y_root", I), ("state", U), ("button", U), ("same_screen", I)]


class Event(ctypes.Union):
    _fields_ = [("button", Button), ("pad", ctypes.c_long * 24)]


def send(kind, top, x, y, to):
    x11 = ctypes.CDLL("libX11.so.6")
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
    x11.XDefaultRootWindow.restype = L
    x11.XTranslateCoordinates.argtypes = [ctypes.c_void_p, L, L, I, I, ctypes.POINTER(I), ctypes.POINTER(I), ctypes.POINTER(L)]
    x11.XSendEvent.argtypes = [ctypes.c_void_p, L, I, ctypes.c_long, ctypes.POINTER(Event)]
    x11.XSync.argtypes = [ctypes.c_void_p, I]
    d = x11.XOpenDisplay(None)
    root = x11.XDefaultRootWindow(d)
    window = top
    while True:  # the innermost window at that point
        a, b, child = I(), I(), L()
        x11.XTranslateCoordinates(d, top, window, x, y, a, b, child)
        if not child.value:
            break
        window = child.value

    def one(what, at, button=0, state=0):
        a, b, c, e, child = I(), I(), I(), I(), L()
        x11.XTranslateCoordinates(d, top, window, *at, a, b, child)
        x11.XTranslateCoordinates(d, top, root, *at, c, e, child)
        event = Event()
        event.button = Button(type=what, send_event=1, display=d, window=window, root=root, time=int(time.monotonic() * 1000) & 0xffffffff,
                              x=a.value, y=b.value, x_root=c.value, y_root=e.value, state=state, button=button, same_screen=1)
        x11.XSendEvent(d, window, 1, {4: 1 << 2, 5: 1 << 3, 6: 1 << 6}[what], event)
        x11.XSync(d, 0)
        time.sleep(0.02)

    def press(button, at=(x, y)):
        one(4, at, button)
        one(5, at, button, 1 << (7 + button))

    one(6, (x, y))
    if kind in ("click", "double"):
        for _ in range(2 if kind == "double" else 1):
            press(1)
    elif kind == "right":
        press(3)
    elif kind == "wheel":
        for _ in range(5):
            press(5)
    else:
        one(4, (x, y), 1)
        for step in range(1, 9):
            one(6, (x + (to[0] - x) * step // 8, y + (to[1] - y) * step // 8), 0, 1 << 8)
        one(5, tuple(to), 1, 1 << 8)
    return {"window": window, "innermost": window != top}


def state(pid):
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
    said = {"texts": [], "bars": [], "status": [], "selected": [], "windows": len(subprocess.run(["xdotool", "search", "--onlyvisible", "--pid", str(pid)], text=True, capture_output=True).stdout.split())}

    def walk(node, depth=0):
        if node is None or depth > 30:
            return
        try:
            role, states = node.get_role_name(), node.get_state_set()
            if role in ("text", "entry") and states.contains(Atspi.StateType.EDITABLE):
                marked = Atspi.Text.get_selection(node, 0) if Atspi.Text.get_n_selections(node) else None
                said["texts"].append([Atspi.Text.get_caret_offset(node), marked and [marked.start_offset, marked.end_offset]])
            elif role == "scroll bar":
                said["bars"].append(round(Atspi.Value.get_current_value(node)))
            elif role == "status bar" or role == "label" and "selected" in (node.get_name() or ""):
                said["status"].append(node.get_name())
            elif states.contains(Atspi.StateType.SELECTED) and role in ("icon", "table cell", "list item"):
                said["selected"].append(node.get_name())
            for index in range(min(node.get_child_count(), 200)):
                walk(node.get_child_at_index(index), depth + 1)
        except Exception:
            return

    desktop = Atspi.get_desktop(0)
    for index in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(index)
        if app is not None and app.get_process_id() == pid:
            walk(app)
    return said


what, rest = sys.argv[1], [int(float(part)) for part in sys.argv[2:]]
print(json.dumps(state(rest[0]) if what == "state" else send(what, rest[0], rest[1], rest[2], rest[3:5])))
