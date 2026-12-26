"""What lies under the pill on Linux: scripts/pill/stage.swift's window, in GTK."""
import json
import os
import sys

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import Gdk, GLib, Gtk

path = sys.argv[1]
state = {"presses": 0, "full": False}
window = Gtk.Window(title="Stage")
area = Gdk.Display.get_default().get_monitor(0).get_geometry()
window.set_default_size(area.width, area.height // 2)
window.move(0, 0)
window.set_decorated(False)
window.add_events(Gdk.EventMask.BUTTON_PRESS_MASK)


seen = set()


def pressed(_, event):
    # GTK may bring one press more than once.
    if event.time not in seen:
        seen.add(event.time)
        state["presses"] += 1


window.connect("button-press-event", pressed)
window.connect("window-state-event", lambda _, event: state.update(full=bool(event.new_window_state & Gdk.WindowState.FULLSCREEN)))
window.show_all()
window.present()
last = [None]


def look():
    now = json.dumps({"active": window.is_active(), "key": window.is_active(), **state})
    if now != last[0]:
        last[0] = now
        with open(path, "a") as out:
            out.write(now + "\n")
    if os.path.exists(path + ".full"):
        os.remove(path + ".full")
        window.fullscreen()
    return True


GLib.timeout_add(10, look)
Gtk.main()
