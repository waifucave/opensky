"""scripts/window/stage.swift's windows on Linux, in GTK."""
import json
import sys
import threading

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk

cover = "cover" in sys.argv
say = lambda **row: print(json.dumps(row), flush=True)
GLib.set_prgname("cover" if cover else "stage")
MARKS = [((40, 40), (1, 0, 0)), ((280, 40), (0, 1, 0)), ((40, 150), (0, 0, 1))]


def ground(widget, pen):
    pen.set_source_rgb(*((1, 0, 1) if cover else (0.12, 0.14, 0.2)))
    pen.paint()
    for (x, y), color in [] if cover else MARKS:
        pen.set_source_rgb(*color)
        pen.rectangle(x - 10, y - 10, 20, 20)
        pen.fill()
    return False


seen = set()


def make(title, x, y, width, height, belongs=None):
    window = Gtk.Window(title=title)
    window.set_decorated(False)
    window.set_app_paintable(True)
    window.add_events(Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.KEY_PRESS_MASK)
    window.connect("draw", ground)

    def pressed(_, event):
        if event.time not in seen:
            seen.add(event.time)
            say(press=[round(event.x), round(event.y)], window=title)

    window.connect("button-press-event", pressed)
    window.connect("key-press-event", lambda _, event: say(text=event.string, window=title))
    window.set_default_size(width, height)
    window.move(x, y)
    if belongs:
        window.set_transient_for(belongs)
        window.set_type_hint(Gdk.WindowTypeHint.DIALOG)
    return window


window = make("Cover" if cover else "Stage", 200, 200, 320, 200)
if cover:
    window.set_keep_above(True)
    window.set_accept_focus(False)
else:
    box, button, menu = Gtk.Fixed(), Gtk.Button(label="Choose"), Gtk.Menu()
    for index in range(1, 9):
        item = Gtk.MenuItem(label=f"Choice {index}")
        item.connect("activate", lambda one: say(choice=one.get_label()))
        menu.append(item)
    menu.show_all()
    button.set_size_request(120, 25)
    button.set_can_focus(False)
    button.connect("clicked", lambda one: menu.popup_at_widget(one, Gdk.Gravity.SOUTH_WEST, Gdk.Gravity.NORTH_WEST, None))
    box.put(button, 130, 158)
    window.add(box)
window.show_all()
others = {}


def report():
    place = window.get_window()
    if place is None:
        return
    _, x, y = place.get_origin()
    row = {"frame": [x, y, place.get_width(), place.get_height()], "window": window.get_title(), "number": place.get_xid(), "active": window.is_active(),
           "full": bool(place.get_state() & Gdk.WindowState.FULLSCREEN), "scale": 1}
    if not cover:
        row.update(marks=[at for at, _ in MARKS], menu=[190, 170])
    say(**row)


def command(line):
    what, *rest = line.split()
    n = [int(float(one)) for one in rest]
    x, y = window.get_position()
    if what == "place":
        window.move(n[0], n[1])
        window.resize(n[2], n[3])
    elif what == "least":
        window.set_size_request(n[0], n[1])
    elif what == "run":
        run = {"step": 2, "done": 0}

        def on():
            left, top = window.get_position()
            window.move(left + run["step"], top)
            run["done"] += 1
            if run["done"] % 100 == 0:
                run["step"] = -run["step"]
            return True

        others["run"] = GLib.timeout_add(20, on)
    elif what == "still":
        GLib.source_remove(others.pop("run"))
    elif what in ("dialog", "second"):
        others[what] = make("Dialog", x + 200, y + 150, 220, 160, window) if what == "dialog" else make("Second", x + 40, y + 30, 260, 160)
        others[what].show_all()
        others[what].present()
    elif what in ("nodialog", "nosecond"):
        others.pop(what[2:]).destroy()
    elif what == "minimize":
        window.iconify()
    elif what == "full":
        window.unfullscreen() if window.get_window().get_state() & Gdk.WindowState.FULLSCREEN else window.fullscreen()
    elif what == "front":
        window.present_with_time(Gdk.CURRENT_TIME)
    elif what == "level":
        window.set_keep_above(n[0] > 0)
    elif what == "hide":
        window.hide()
    elif what == "show":
        window.show()
    elif what == "close":
        window.destroy()
        return
    elif what == "quit":
        Gtk.main_quit()
        return
    GLib.timeout_add(150, lambda: report() and False)


def read():
    for line in sys.stdin:
        GLib.idle_add(lambda text=line.strip(): command(text) and False)
    GLib.idle_add(Gtk.main_quit)


threading.Thread(target=read, daemon=True).start()
GLib.timeout_add(500, lambda: report() and False)
Gtk.main()
