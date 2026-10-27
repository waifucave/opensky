#!/usr/bin/env python3
"""Small GTK window used by local integration tests."""

import os
import sys

os.environ.setdefault("GDK_BACKEND", "x11")

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, GLib


class Fixture(Gtk.Application):
    def __init__(self):
        super().__init__(application_id="org.opensky.Fixture")

    def do_activate(self):
        window = Gtk.ApplicationWindow(application=self, title="OpenSky Fixture")
        window.set_default_size(480, 360)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, margin=12)
        entry = Gtk.Entry()
        entry.set_text("alpha beta alpha")
        entry.get_accessible().set_name("Body")
        entry.grab_focus()
        button = Gtk.Button(label="Save")
        button.get_accessible().set_name("Save")
        scrolled = Gtk.ScrolledWindow()
        scrolled.set_min_content_height(120)
        view = Gtk.TextView()
        view.get_buffer().set_text("\n".join(f"line {index}" for index in range(40)))
        view.get_accessible().set_name("Log")
        scrolled.add(view)
        box.pack_start(entry, False, False, 0)
        box.pack_start(button, False, False, 0)
        box.pack_start(scrolled, True, True, 0)
        window.add(box)
        window.show_all()
        if "--quit-ms" in sys.argv:
            delay = int(sys.argv[sys.argv.index("--quit-ms") + 1])
            GLib.timeout_add(delay, self.quit)


def main():
    app = Fixture()
    app.run(["opensky-fixture"])


if __name__ == "__main__":
    main()
