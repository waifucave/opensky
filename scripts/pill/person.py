"""The person at the mouse on Linux, for scripts/pill/run.mjs, as scripts/pill/person.swift: click, move, windows, pixel, photo."""
import json
import subprocess
import sys
import time

import gi

gi.require_version("Gdk", "3.0")
from gi.repository import Gdk

what, rest = sys.argv[1], sys.argv[2:]
run = lambda *args: subprocess.run(args, capture_output=True, text=True).stdout
if what in ("click", "move"):
    run("xdotool", "mousemove", "--sync", rest[0], rest[1])
    time.sleep(0.05)
    if what == "click":
        run("xdotool", "mousedown", "1")
        time.sleep(0.05)
        run("xdotool", "mouseup", "1")
elif what == "windows":
    found = []
    for number in rest:
        said = dict(line.strip().split(": ", 1) for line in run("xwininfo", "-id", number).splitlines() if ": " in line)
        if said.get("Map State") == "IsViewable":
            found.append({"number": int(number), "x": int(said["Absolute upper-left X"]), "y": int(said["Absolute upper-left Y"]), "width": int(said["Width"]), "height": int(said["Height"])})
    print(json.dumps(found))
elif what == "photo":
    root = Gdk.get_default_root_window()
    Gdk.pixbuf_get_from_window(root, 0, 0, root.get_width(), root.get_height()).savev(rest[0], "png", [], [])
elif what == "differs":
    # How many points of an area differ between two pictures; the second one begins at the last two numbers.
    from gi.repository import GdkPixbuf
    one, other = (GdkPixbuf.Pixbuf.new_from_file(name) for name in rest[:2])
    x, y, wide, high, left, top = map(int, rest[2:])
    read = [(picture.get_pixels(), picture.get_rowstride(), picture.get_n_channels()) for picture in (one, other)]
    def point(which, px, py):
        pixels, stride, size = read[which]
        return pixels[py * stride + px * size:py * stride + px * size + 3]
    print(sum(point(0, px, py) != point(1, px - left, py - top) for px in range(x, x + wide) for py in range(y, y + high)))
elif what == "pixel":
    from gi.repository import GdkPixbuf
    picture = GdkPixbuf.Pixbuf.new_from_file(rest[0])
    at = int(rest[2]) * picture.get_rowstride() + int(rest[1]) * picture.get_n_channels()
    print(json.dumps(list(picture.get_pixels()[at:at + 3])))
