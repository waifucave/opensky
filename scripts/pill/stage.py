"""What lies under the pill on Linux: scripts/pill/stage.swift's window, in GTK."""
import json
import os
import sys

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk

path = sys.argv[1]
state = {"presses": 0, "full": False, "held": False}
window = Gtk.Window(title="Stage")
area = Gdk.Display.get_default().get_monitor(0).get_geometry()
window.set_default_size(area.width, area.height // 2)
window.move(0, 0)
window.set_decorated(False)
if "button" in sys.argv:
    buttons = Gtk.Fixed()
    save = Gtk.Button(label="Save")
    save.set_size_request(140, 50)

    def saved(*_):
        with open(path + ".saved", "a") as out:
            out.write("s")

    save.connect("clicked", saved)
    buttons.put(save, 400, 100)
    window.add(buttons)
    buttons.show_all()
window.add_events(Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.KEY_PRESS_MASK | Gdk.EventMask.KEY_RELEASE_MASK)


seen = set()


def pressed(_, event):
    # GTK may bring one press more than once.
    if event.time not in seen:
        seen.add(event.time)
        state["presses"] += 1


def ground(widget, pen):
    # A pattern, so that a picture of it shows what was really there.
    for x in range(0, widget.get_allocated_width(), 6):
        for y in range(0, widget.get_allocated_height(), 6):
            pen.set_source_rgb(((x // 6) * 37 % 101) / 200 + 0.4, ((y // 6) * 53 % 97) / 200 + 0.4, ((x + y) // 6 * 29 % 89) / 200 + 0.5)
            pen.rectangle(x, y, 6, 6)
            pen.fill()
    return False


window.set_app_paintable(True)
window.connect("draw", ground)
window.connect("key-press-event", lambda *_: state.update(held=True))
window.connect("key-release-event", lambda *_: state.update(held=False))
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
