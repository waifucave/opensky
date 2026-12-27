"""The person's window: a text box that must stay empty. What reaches it is written to argv[1]."""
import sys
import gi

gi.require_version("Gtk", "3.0")
from gi.repository import Gtk

window = Gtk.Window(title="Person")
window.set_default_size(420, 160)
entry = Gtk.Entry()
entry.connect("changed", lambda box: open(sys.argv[1], "w").write(box.get_text()))
window.add(entry)
window.connect("destroy", Gtk.main_quit)
open(sys.argv[1], "w").write("")
window.show_all()
Gtk.main()
