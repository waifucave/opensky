"""The person's window: a text box that must stay empty. What reaches it is written to argv[1]."""
import os
import sys
import gi

gi.require_version("Gtk", "3.0")
from gi.repository import Gtk

window = Gtk.Window(title="Person")
window.set_default_size(420, 160)


def write(text):
    # Swapped in whole: whoever reads it at that moment has the text before or after a key, never an empty file.
    with open(sys.argv[1] + ".new", "w") as new:
        new.write(text)
    os.replace(sys.argv[1] + ".new", sys.argv[1])


entry = Gtk.Entry()
entry.connect("changed", lambda box: write(box.get_text()))
window.add(entry)
window.connect("destroy", Gtk.main_quit)
write("")
window.show_all()
Gtk.main()
