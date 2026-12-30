#!/usr/bin/env python3
"""OpenSky's Linux driver. JSON lines on stdin and stdout.

An act on an attached app goes through AT-SPI, the desktop's accessibility interface, and leaves the person's
pointer, keyboard and front window alone. A click, a scroll or a drag the app offers no way for is refused before
anything is done: an attached app never uses the person's mouse (events sent to a window by themselves are no way
either: GTK apps and Chrome took none, and an Electron app came to the front). Typing and keys it takes in no other
way bring its window forward for a moment. Every reply to an act says which it was: "background" or "foreground".
XTest (xdotool) moves the real pointer in foreground mode alone (`screen_input`).

The foreground needs an X11 session. In a Wayland session, also one that runs X11 programs, AT-SPI still reads
apps and acts on them; pointing, free typing and pictures are answered with a plain error.
"""

from __future__ import annotations

import base64
import ctypes
import ctypes.util
import glob
import importlib.util
import json
import os
import queue
import shlex
import subprocess
import sys
import threading
import time
from configparser import ConfigParser
from shutil import which

try:
    import gi

    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
except Exception as exc:  # pragma: no cover - import error is reported per call
    Atspi = None
    ATSPI_ERROR = str(exc)
else:
    ATSPI_ERROR = ""

MAX_NODES = 2500
LOADING_ROLES = {"progress bar", "spinner", "animation"}
SECURE_ROLE = "password text"
PRESS_ACTIONS = ("click", "press", "activate", "jump", "toggle", "select", "expand or contract", "do default", "dodefault")
# In a list, a click selects; opening is an action of its own.
MENU_ACTIONS = ("showcontextmenu", "show menu", "popup", "menu")
OPEN_ACTIONS = ("activate", "open")
ITEM_ROLES = {"icon", "table cell", "list item", "tree item", "table row"}
PERSON_QUIET_SECONDS = 0.8
OWN_INPUT_MARGIN = 0.15
BUTTONS = {"left": "1", "l": "1", "middle": "2", "m": "2", "right": "3", "r": "3"}

last_own_input = None
held_keys = []
chosen = {}  # app id -> the text field a click chose, where typing then goes
identities = {}  # pid -> the app's identifier
known_names = {}  # pid -> the name the desktop shows for it


class DriverError(Exception):
    def __init__(self, error):
        super().__init__(error["message"])
        self.error = error


def fail(code, message, **details):
    raise DriverError({"code": code, "message": message, **details})


def reply(message_id, ok, result=None, error=None):
    payload = {"id": message_id, "ok": ok}
    payload["result" if ok else "error"] = result if ok else error
    write_line(payload)


writing = threading.Lock()


def write_line(payload):
    with writing:
        sys.stdout.write(json.dumps(payload) + "\n")
        sys.stdout.flush()


def display():
    return os.environ.get("DISPLAY") or ""


def wayland():
    """A Wayland session. It mostly has an X11 display as well, for older programs: what XTest and X11 say there holds for those alone."""
    return bool(os.environ.get("WAYLAND_DISPLAY"))


SESSION_NAMES = ("DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP")


def join_desktop():
    """A host that runs as a service of the person's own has none of the desktop's names in its environment, and may have started before
    the desktop did. The person's service manager is told them when the desktop starts, so it is asked, each time until there is one."""
    if display() or wayland():
        return
    runtime = f"/run/user/{os.getuid()}"
    if not os.environ.get("XDG_RUNTIME_DIR") and os.path.isdir(runtime):
        os.environ["XDG_RUNTIME_DIR"] = runtime
    try:
        told = subprocess.run(["systemctl", "--user", "show-environment"], check=False, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3).stdout
    except (OSError, subprocess.TimeoutExpired):
        return
    found = dict(line.split("=", 1) for line in told.splitlines() if "=" in line)
    if found.get("DISPLAY") or found.get("WAYLAND_DISPLAY"):
        # A value the manager had to quote is one no such name ever has.
        os.environ.update({name: found[name] for name in SESSION_NAMES if found.get(name) and not found[name].startswith("$'")})


def run(args, check=True, timeout=10):
    done = subprocess.run(args, check=False, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if check and done.returncode != 0:
        fail("input_failed", done.stderr.strip() or done.stdout.strip() or "command failed", command=args)
    return done


def until(done, seconds):
    deadline = time.time() + seconds
    while True:
        if done():
            return True
        if time.time() >= deadline:
            return False
        time.sleep(0.02)


def enable_accessibility():
    """Tells this session's apps that something reads them. Browsers and Electron apps build no tree otherwise."""
    try:
        from gi.repository import Gio, GLib

        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        for name in ("IsEnabled", "ScreenReaderEnabled"):
            bus.call_sync("org.a11y.Bus", "/org/a11y/bus", "org.freedesktop.DBus.Properties", "Set",
                          GLib.Variant("(ssv)", ("org.a11y.Status", name, GLib.Variant("b", True))), None, Gio.DBusCallFlags.NONE, 2000, None)
    except Exception as exc:
        sys.stderr.write(f"accessibility status not set: {exc}\n")


# ---- which app


def desktop_entries():
    found = []
    roots = ["~/.local/share/applications", "/usr/share/applications", "/usr/local/share/applications", "/var/lib/snapd/desktop/applications", "/var/lib/flatpak/exports/share/applications"]
    for root in roots:
        for path in sorted(glob.glob(os.path.join(os.path.expanduser(root), "*.desktop"))):
            parser = ConfigParser(interpolation=None, strict=False)
            try:
                parser.read(path, encoding="utf-8")
                section = parser["Desktop Entry"]
                parts = [part for part in shlex.split(section.get("Exec", "")) if not part.startswith("%")]
            except Exception:
                continue
            if section.get("Type", "Application") != "Application":
                continue
            found.append({
                "id": os.path.splitext(os.path.basename(path))[0], "displayName": section.get("Name", os.path.basename(path)),
                "path": path, "exec": parts, "wmClass": section.get("StartupWMClass", ""), "isRunning": False, "pid": None,
                "hidden": section.get("NoDisplay", "false").lower() == "true", "icon": section.get("Icon", ""),
            })
    return found


def main_first(entries):
    """Several entries can run one program: a hidden double (Chrome has one), its settings, one per kind of document. The app itself is the
    one people see that adds the fewest words of its own to the program."""
    return sorted(entries, key=lambda entry: (entry["hidden"], len(entry["exec"]), len(entry["id"])))


def program_of(pid):
    """The program file a process runs. Its command line can be rewritten by the program itself."""
    try:
        return os.readlink(f"/proc/{pid}/exe")
    except OSError:
        return (command_of(pid) or [""])[0]


def command_of(pid):
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as source:
            return [part.decode("utf-8", "replace") for part in source.read().split(b"\x00") if part]
    except OSError:
        return []


def window_class(pid):
    if not display() or not which("xprop"):
        return ""
    for window in windows_of(pid)[:3]:
        text = run(["xprop", "-id", window, "WM_CLASS"], check=False).stdout
        if "=" in text:
            return text.split("=", 1)[1].split(",")[-1].strip().strip('"')
    return ""


INTERPRETERS = ("python", "node", "bash", "sh", "perl", "ruby", "gjs", "java")


def identity(pid, name):
    """One identifier per app: its desktop entry's, else the program (or script) it runs, else its accessible name."""
    if pid in identities:
        return identities[pid]
    command = command_of(pid)
    program = program_of(pid)
    script = next((part for part in command[1:] if os.path.isabs(part) and os.path.isfile(part)), "") if os.path.basename(program).startswith(INTERPRETERS) else ""
    folded = window_class(pid).casefold()
    base = os.path.basename(program).casefold()
    entries = [] if script else main_first(desktop_entries())
    entry = next((e for e in entries if folded and folded in (e["id"].casefold(), e["wmClass"].casefold())), None)
    entry = entry or next((e for e in entries if e["exec"] and base and base == os.path.basename(e["exec"][0]).casefold() and base not in INTERPRETERS), None)
    found = entry["id"] if entry else script or program or name
    if entry:
        known_names[pid] = entry["displayName"]
    if found:
        identities[pid] = found
    return found or f"pid-{pid}"


def running_apps():
    if Atspi is None:
        fail("atspi_unavailable", ATSPI_ERROR or "AT-SPI typelib is not installed")
    desktop = Atspi.get_desktop(0)
    apps = []
    for index in range(desktop.get_child_count()):
        child = desktop.get_child_at_index(index)
        if child is None:
            continue
        try:
            pid = int(child.get_process_id() or 0)
            name = child.get_name() or ""
            if child.get_child_count() == 0:
                continue
        except Exception:
            continue
        command = command_of(pid)
        apps.append({"id": identity(pid, name), "ownName": name, "displayName": known_names.get(pid) or name or os.path.basename(command[0] if command else "") or f"pid-{pid}",
                     "path": " ".join(command), "isRunning": True, "pid": pid, "atspi": child})
    return apps


def frame_of(app):
    """The app's active window, else the first one that is showing."""
    root = app["atspi"]
    frames = [root.get_child_at_index(index) for index in range(root.get_child_count())]
    frames = [frame for frame in frames if frame is not None]
    for wanted in (Atspi.StateType.ACTIVE, Atspi.StateType.SHOWING):
        for frame in frames:
            try:
                if frame.get_state_set().contains(wanted):
                    return frame
            except Exception:
                continue
    return frames[0] if frames else root


def title_of(app):
    try:
        return frame_of(app).get_name() or ""
    except Exception:
        return ""


def matches(app, query):
    needle = str(query).strip()
    if not needle:
        return False
    folded = needle.casefold()
    program = app["exec"][0] if app.get("exec") else program_of(app.get("pid"))
    values = [app.get("id"), app.get("displayName"), app.get("ownName"), app.get("path"), app.get("title"), os.path.basename(program), program]
    if any(value and value.casefold() == folded for value in values):
        return True
    return os.path.isabs(needle) and needle in (app.get("path") or "").split(" ")


def find_running(query):
    apps = running_apps()
    for app in apps:
        if matches(app, query):
            return app
    for app in apps:
        app["title"] = title_of(app)
        if matches(app, query):
            return app
    return None


def find_installed(query):
    entries = [entry for entry in desktop_entries() if matches(entry, query)]
    if entries:
        folded = str(query).strip().casefold()
        named = [entry for entry in entries if folded in (entry["id"].casefold(), entry["displayName"].casefold())]
        found = next((entry for entry in main_first(named) if not entry["hidden"]), None) or main_first(entries)[0]
        # Asked for by its hidden double's name, it is still the same app.
        return next((entry for entry in desktop_entries() if found["hidden"] and not entry["hidden"] and entry["exec"] == found["exec"]), found)
    path = os.path.realpath(query) if os.path.isabs(str(query)) else None
    if path and os.path.isfile(path) and (os.access(path, os.X_OK) or path.endswith(".py")):
        return {"id": path, "displayName": os.path.basename(path), "path": path, "exec": [path] if os.access(path, os.X_OK) else ["python3", path], "isRunning": False, "pid": None}
    return None


ICON_MAX_BYTES = 48 * 1024
ICON_SIZES = ("64x64", "72x72", "96x96", "128x128", "48x48", "256x256", "512x512")


def app_icon(query):
    """The app's own icon as a small PNG in base64, from the file its desktop entry names; None where there is none."""
    name = (find_installed(query) or {}).get("icon") or ""
    data = [os.path.expanduser("~/.local/share"), *(os.environ.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share").split(":"), "/usr/share", "/var/lib/flatpak/exports/share"]
    if os.path.isabs(name):
        files = [name]
    elif name and "/" not in name:
        files = [os.path.join(root, "icons/hicolor", size, "apps", f"{name}.png") for size in ICON_SIZES for root in data]
        files += [os.path.join(root, "pixmaps", f"{name}.png") for root in data]
        files += [os.path.join(root, place, f"{name}.svg") for place in ("icons/hicolor/scalable/apps", "pixmaps") for root in data]
    else:
        files = []
    path = next((file for file in files if os.path.isfile(file)), None)
    if path is None:
        return None
    if path.endswith(".png") and os.path.getsize(path) <= ICON_MAX_BYTES:
        with open(path, "rb") as source:
            picture = source.read()
    else:
        try:
            gi.require_version("GdkPixbuf", "2.0")
            from gi.repository import GdkPixbuf
            picture = bytes(GdkPixbuf.Pixbuf.new_from_file_at_size(path, 64, 64).save_to_bufferv("png", [], [])[1])
        except Exception:
            return None
    return base64.b64encode(picture).decode() if picture.startswith(b"\x89PNG") and len(picture) <= ICON_MAX_BYTES else None


def resolve(query, launch=False):
    app = find_running(query)
    if app:
        return app
    entry = find_installed(query)
    if entry:
        app = next((item for item in running_apps() if item["id"] == entry["id"]), None) or awake(entry)
        if app:
            return app
        if launch:
            return launch_entry(entry)
        return entry
    fail("app_not_found", f"No app matches {query}")


def awake(entry):
    """An open app that has built no accessibility tree yet: browsers and others build theirs only once something looks. It is waited
    for and never started again, because a second copy opens a window of its own in front of the person."""
    if not has_window(entry["id"]):
        return None
    found = []

    def built():
        found[:] = [app for app in running_apps() if app["id"] == entry["id"]]
        return bool(found)

    if not until(built, 10):
        fail("app_unreadable", f"{entry['displayName']} is open, but it was started before accessibility was on, so it can't be read. Once the person has closed and opened it again, it can.")
    until(lambda: not is_loading(found[0]), 2)
    return found[0]


def has_window(app_id):
    """Whether a window in this session belongs to the app, whatever accessibility says of it."""
    if not display() or not which("xprop") or not which("xdotool"):
        return False
    windows = run(["xprop", "-root", "_NET_CLIENT_LIST"], check=False).stdout.partition("#")[2]
    for window in windows.replace(",", " ").split():
        pid = run(["xdotool", "getwindowpid", window], check=False).stdout.strip()
        if pid.isdigit() and identity(int(pid), "") == app_id:
            return True
    return False


def launch_entry(entry):
    if not entry.get("exec"):
        fail("app_not_found", f"No executable for {entry.get('id')}")
    before = active_window()
    env = os.environ.copy()
    env.setdefault("ACCESSIBILITY_ENABLED", "1")
    child = subprocess.Popen(entry["exec"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True, env=env)
    found = None
    deadline = time.time() + 15
    while time.time() < deadline and found is None:
        time.sleep(0.2)
        for app in running_apps():
            if app["id"] == entry["id"] or app["pid"] == child.pid or matches(app, entry["displayName"]):
                identities[app["pid"]] = app["id"] = entry["id"]
                known_names[app["pid"]] = app["displayName"] = entry["displayName"]
                found = app
                break
    if found is None:
        fail("launch_failed", f"Started {entry['displayName']} but it did not appear in AT-SPI")
    until(lambda: not is_loading(found), 2)
    # A window manager gives a new window the focus; the person's window gets it back.
    if before and active_window() != before:
        run(["xdotool", "windowactivate", "--sync", before], check=False)
    return found


# ---- windows and the screen (X11)


def windows_of(pid):
    if not pid or not display() or not which("xdotool"):
        return []
    # The search walks every window on the screen. When any of them closes meanwhile, whoever's it is, xdotool ends with an X error and names none.
    for _ in range(5):
        done = run(["xdotool", "search", "--onlyvisible", "--pid", str(pid)], check=False)
        if done.returncode == 0 or "X Error" not in done.stderr:
            break
    return [line for line in done.stdout.split() if line]


def window_of(app, title=None):
    ids = windows_of(app.get("pid"))
    if title:
        for window in ids:
            if run(["xdotool", "getwindowname", window], check=False).stdout.strip() == title:
                return window
    return ids[-1] if ids else None


def active_window():
    if not display() or wayland() or not which("xdotool"):
        return None
    done = run(["xdotool", "getactivewindow"], check=False)
    return done.stdout.strip() if done.returncode == 0 else None


def gdk():
    if wayland():
        fail("wayland_session", "OpenSky takes no pictures in a Wayland session. The app's element list says what is in its window.")
    if not display():
        fail("no_display", "Pictures and pointing need an X11 session; this one has none.")
    try:
        gi.require_version("Gdk", "3.0")
        gi.require_version("GdkX11", "3.0")
        from gi.repository import Gdk, GdkX11

        return Gdk, GdkX11
    except Exception as exc:
        fail("gdk_unavailable", f"GTK 3's typelib is not installed: {exc}")


redirected = set()


def keep_contents(window):
    """Asks the X server to keep this window's own picture, so it can be taken while other windows cover it."""
    if window in redirected or not display() or wayland():
        return
    redirected.add(window)
    try:
        x11 = ctypes.CDLL(ctypes.util.find_library("X11"))
        composite = ctypes.CDLL(ctypes.util.find_library("Xcomposite"))
        x11.XOpenDisplay.restype = ctypes.c_void_p
        keep_contents.display = getattr(keep_contents, "display", None) or x11.XOpenDisplay(None)
        composite.XCompositeRedirectWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int]
        composite.XCompositeRedirectWindow(keep_contents.display, int(window), 0)
        x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x11.XSync(keep_contents.display, 0)
        time.sleep(0.15)
    except Exception as exc:
        sys.stderr.write(f"covered windows cannot be pictured: {exc}\n")


def save_picture(source, rect, path):
    """Saves `rect` (relative to `source`'s own origin) as a PNG of exactly that size; what lies outside stays black."""
    Gdk, _ = gdk()
    from gi.repository import GdkPixbuf

    x, y, width, height = rect
    own_width, own_height = source.get_width(), source.get_height()
    left, top, right, bottom = max(x, 0), max(y, 0), min(x + width, own_width), min(y + height, own_height)
    if width < 2 or height < 2 or right <= left or bottom <= top:
        fail("screenshot_failed", "The window has no visible size")
    part = Gdk.pixbuf_get_from_window(source, left, top, right - left, bottom - top)
    if part is None:
        fail("screenshot_failed", "The window could not be pictured")
    whole = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, False, 8, width, height)
    whole.fill(0x000000FF)
    part.copy_area(0, 0, right - left, bottom - top, whole, left - x, top - y) if not part.get_has_alpha() else part.composite(
        whole, left - x, top - y, right - left, bottom - top, left - x, top - y, 1, 1, GdkPixbuf.InterpType.NEAREST, 255)
    whole.savev(path, "png", [], [])
    return {"path": path, "width": width, "height": height, "fileWritten": True}


def screenshot(app, path):
    Gdk, GdkX11 = gdk()
    # A picture only needs the frame. Leave the controls for a list read.
    frame = frame_of(app)
    place = extents(frame)
    window = window_of(app, safe(frame.get_name))
    if not window or not place:
        fail("screenshot_failed", "The app has no window on this screen")
    keep_contents(window)
    source = GdkX11.X11Window.foreign_new_for_display(Gdk.Display.get_default(), int(window))
    if source is None:
        fail("screenshot_failed", "The window is gone")
    _, left, top = source.get_origin()
    picture = save_picture(source, (place["x"] - left, place["y"] - top, place["width"], place["height"]), path)
    picture["windowRef"] = window_ref(app, frame, window, place)
    return picture


# ---- reading


def extents(node):
    try:
        rect = node.get_extents(Atspi.CoordType.SCREEN)
        return {"x": int(rect.x), "y": int(rect.y), "width": int(rect.width), "height": int(rect.height)}
    except Exception:
        return None


def is_secure(node):
    try:
        return node is not None and node.get_role_name() == SECURE_ROLE
    except Exception:
        return False


def refuse_secure(node):
    if is_secure(node):
        fail("secure_field", "A password field is filled in by the person")


def text_value(node, limit=8000):
    try:
        count = int(node.get_character_count() or 0)
        return Atspi.Text.get_text(node, 0, min(count, limit)) if count > 0 else None
    except Exception:
        return None


def full_text(node):
    return text_value(node, 10_000_000) or ""


def action_names(node):
    try:
        return [name for name in (node.get_action_name(index) for index in range(int(node.get_n_actions() or 0))) if name]
    except Exception:
        return []


def state_names(node):
    try:
        states = node.get_state_set()
    except Exception:
        return []
    names = ["SHOWING", "EDITABLE", "FOCUSABLE", "FOCUSED", "ENABLED", "BUSY", "SELECTED", "EXPANDED", "CHECKED"]
    return [name.lower() for name in names if getattr(Atspi.StateType, name, None) is not None and states.contains(getattr(Atspi.StateType, name))]


opened_up = set()


def open_up(app):
    """A browser started the ordinary way shows only an empty window until something asks for more than a name: the window says that it
    has a child, and hands out none. One question about the window's attributes makes it build the rest; it is asked once per program,
    and waited for."""
    frame = frame_of(app)
    if frame is None or app.get("pid") in opened_up or not safe(frame.get_child_count) or len(walk_tree(app)) > 1:
        return
    opened_up.add(app.get("pid"))
    safe(frame.get_attributes)

    def filled():
        safe(frame.clear_cache)
        return len(walk_tree(app)) > 1

    if until(filled, 5):
        until(lambda: not is_loading(app), 2)


def way_to_page(node, depth=0):
    """The places of the children that lead from a window to its web page, or None. A browser's tabs, New Tab and address field are listed
    before the page, which can be longer than a list may be."""
    if node is None or depth > 40:
        return None
    if safe(node.get_role_name) == "document web":
        return []
    for index in range(min(safe(node.get_child_count) or 0, 200)):
        child = safe(lambda: node.get_child_at_index(index))
        if child is None or safe(lambda: child.get_state_set().contains(Atspi.StateType.VISIBLE)) is False:
            continue
        rest = way_to_page(child, depth + 1)
        if rest is not None:
            return [index, *rest]
    return None


def walk_tree(app):
    """(element, depth, parent index) for every element of the app's window, in the order the numbers are given."""
    out = []
    frame = frame_of(app)
    # Chrome and what is built on it list every button their window could have; only what is there now is part of it. A page's own parts
    # are all kept: they say so for what is scrolled away too.
    chromium = "chromium" in str(safe(lambda: frame.get_toolkit_name()) or "").casefold()

    way = way_to_page(frame) if chromium else None

    def walk(node, depth, parent, page=False, way=None):
        if node is None or len(out) >= MAX_NODES or depth > 120:
            return
        if chromium and depth and not page and safe(lambda: node.get_state_set().contains(Atspi.StateType.VISIBLE)) is False:
            return
        index = len(out)
        out.append((node, depth, parent))
        try:
            children = [node.get_child_at_index(child) for child in range(min(node.get_child_count(), MAX_NODES))]
        except Exception:
            return
        # A closed menu lists all it holds; only an open one is part of what is on the screen.
        if safe(node.get_role_name) == "menu" and not any(child is not None and safe(lambda: child.get_state_set().contains(Atspi.StateType.SHOWING)) for child in children):
            return
        page = page or safe(node.get_role_name) == "document web"
        for place in sorted(range(len(children)), key=lambda place: bool(way) and place == way[0]):
            walk(children[place], depth + 1, index, page, way[1:] if way and place == way[0] else None)

    walk(frame, 0, None, way=way)
    return out


def build_tree(app):
    items = walk_tree(app)
    origin = extents(items[0][0]) if items else None
    origin = origin or {"x": 0, "y": 0, "width": 0, "height": 0}
    nodes = []
    focused = None
    for index, (node, depth, parent) in enumerate(items):
        rect = extents(node) or {**origin, "width": 0, "height": 0}
        states = state_names(node)
        secure = is_secure(node)
        if "focused" in states:
            focused = index
        nodes.append({
            "index": index, "role": safe(node.get_role_name) or "unknown", "name": safe(node.get_name) or "",
            # What is in a password field is never read, not even as dots.
            "value": None if secure else (text_value(node) or "").replace("\ufffc", "") or None,
            "description": "password field, filled in by the person" if secure else safe(node.get_description) or "",
            "bounds": {"x": rect["x"] - origin["x"], "y": rect["y"] - origin["y"], "width": rect["width"], "height": rect["height"]},
            "actions": action_names(node), "states": [state for state in states if not (secure and state == "editable")],
            "depth": depth, "parentIndex": parent,
        })
    published[app["id"]] = [(node, None if shown["role"] == "unknown" else shown["role"]) for (node, _, _), shown in zip(items, nodes)]
    title = nodes[0]["name"] if nodes else ""
    window = window_of(app, title)
    return {
        "app": app["id"], "pid": app.get("pid"), "windowId": window, "windowTitle": title, "focusedIndex": focused,
        "windowRef": window_ref(app, items[0][0], window, origin) if items else None,
        "window": {"screenX": origin["x"], "screenY": origin["y"], "width": origin["width"], "height": origin["height"], "title": title or app.get("displayName")},
        "nodes": nodes,
    }


def window_ref(app, frame, window, rect):
    # AT-SPI also identifies dialogs that share an X window, and works without X11.
    path = safe(lambda: frame.path)
    return {"id": window or path, "pid": app.get("pid"), "sheet": path,
            "screenX": rect["x"], "screenY": rect["y"], "width": rect["width"], "height": rect["height"]}


def aim_at_window(app, message):
    ref = message.get("windowRef")
    if not ref:
        return message
    frame = safe(lambda: frame_of(app))
    rect = extents(frame)
    window = window_of(app, safe(lambda: frame.get_name()))
    live = window_ref(app, frame, window, rect) if rect else None
    if (not live or not live["id"] or any(live[key] != ref.get(key) for key in ("pid", "id", "sheet", "width", "height"))
            or safe(lambda: frame.get_state_set().contains(Atspi.StateType.ICONIFIED))):
        fail("window_changed", "The window changed or closed. Look again before acting.")
    aimed = {**message, "windowRef": live}
    for axis, keys in (("screenX", ("x", "fromX", "toX")), ("screenY", ("y", "fromY", "toY"))):
        if message.get("cmd") == "screen_input" and live[axis] != ref[axis]:
            fail("window_changed", "The window moved. Look again before acting.")
        for key in keys:
            if key in aimed:
                aimed[key] += live[axis] - ref[axis]
    return aimed


def safe(read):
    try:
        return read()
    except Exception:
        return None


# By app, the elements of its last list with their roles, in the order of their numbers.
published = {}


def element_at(app, index):
    """The element a number of the last list was given for, also after others came or went. One that is gone is said to be: what a new walk has at that
    place can be something else."""
    listed = published.get(app["id"])
    items = listed if listed is not None else [(node, None) for node, _, _ in walk_tree(app)]
    if index < 0 or index >= len(items):
        fail("element_not_found", f"No element_index {index}")
    node, role = items[index]
    if listed is not None and ((role and safe(node.get_role_name) != role) or safe(lambda: node.get_state_set().contains(Atspi.StateType.DEFUNCT))):
        fail("element_not_found", "That element is gone. Read the app's state again.")
    return node


def is_loading(app):
    # Same controls as a list, without fetching their text, actions or geometry.
    return any(safe(node.get_role_name) in LOADING_ROLES or safe(lambda: node.get_state_set().contains(Atspi.StateType.BUSY))
               for node, _, _ in walk_tree(app))


# ---- the real pointer and keyboard


def need_pointer():
    if wayland():
        fail("wayland_session", "This needs the mouse or the keyboard, which OpenSky can't use in a Wayland session. An app's own buttons and text fields still work.")
    if not display():
        fail("no_display", "DISPLAY is not set")
    if not which("xdotool"):
        fail("input_unavailable", "xdotool is not installed")


def idle_seconds():
    class Info(ctypes.Structure):
        _fields_ = [("window", ctypes.c_ulong), ("state", ctypes.c_int), ("kind", ctypes.c_int), ("since", ctypes.c_ulong), ("idle", ctypes.c_ulong), ("mask", ctypes.c_ulong)]

    try:
        x11 = ctypes.CDLL(ctypes.util.find_library("X11"))
        saver = ctypes.CDLL(ctypes.util.find_library("Xss"))
        x11.XOpenDisplay.restype = ctypes.c_void_p
        x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        x11.XDefaultRootWindow.restype = ctypes.c_ulong
        saver.XScreenSaverQueryInfo.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(Info)]
        idle_seconds.display = getattr(idle_seconds, "display", None) or x11.XOpenDisplay(None)
        info = Info()
        if not idle_seconds.display or not saver.XScreenSaverQueryInfo(idle_seconds.display, x11.XDefaultRootWindow(idle_seconds.display), ctypes.byref(info)):
            return None
        return info.idle / 1000
    except Exception:
        return None


def leave_to_person():
    idle = idle_seconds()
    if idle is None or idle >= PERSON_QUIET_SECONDS:
        return
    own = None if last_own_input is None else time.monotonic() - last_own_input
    if own is None or idle < own - OWN_INPUT_MARGIN:
        fail("person_active", "The person is using the mouse or keyboard")


def send(*args):
    global last_own_input
    # The drawing child can disappear during a wait. Still let go of anything held.
    if args[0] not in ("keyup", "mouseup"):
        require_sign()
    run(["xdotool", *[str(arg) for arg in args]], timeout=60)
    last_own_input = time.monotonic()


# The window the person had in front before an act needed an app there, and the app it gave way to. Typing and keys leave nothing open
# that closes with the focus, so after them the person's window goes back when the call is over; after a key that opens or walks a menu it stays,
# because the menu is open.
gave_way = {"person": None, "app": None, "keys": False}
# What was in front at a call's first act, and when: a browser also comes forward by itself, when one of its tabs is opened.
in_front = {"window": None, "at": 0.0}


def keeps_front(combo):
    parts = {part.casefold() for part in (combo or "").split("+")}
    return bool(parts & {"alt", "menu", "f10", "up", "down", "left", "right"})


def touched_since(then):
    """Whether the last input is the person's own, and later than that moment."""
    idle = idle_seconds()
    own = None if last_own_input is None else time.monotonic() - last_own_input
    return idle is not None and idle < time.monotonic() - then and (own is None or idle < own - OWN_INPUT_MARGIN)


def give_back():
    window, front = gave_way["person"], gave_way["app"]
    seen, at = in_front["window"], in_front["at"]
    in_front["window"] = None
    if not display() or wayland() or (window is None and seen is None):
        return
    now = active_window()
    if window is None:
        if now is None or now == seen or now not in gave_way.get("windows", ()):
            return
        window, front, gave_way["keys"] = seen, now, True
    if now != front or touched_since(at):
        gave_way["person"] = None
    elif gave_way["keys"]:
        gave_way["person"] = None
        safe(lambda: run(["xdotool", "windowactivate", "--sync", window], check=False, timeout=5))


def bring_forward(app, title=None, expected=None):
    need_pointer()
    leave_to_person()
    window = window_of(app, title or title_of(app))
    if expected and window != expected["id"]:
        fail("window_changed", "The window changed or closed. Look again before acting.")
    if not window:
        fail("no_window", f"{app.get('displayName')} has no window on this screen")
    before = active_window()
    if before != window:
        run(["xdotool", "windowactivate", "--sync", window], check=False)
    if active_window() != window:
        fail("not_in_front", f"{app.get('displayName')} did not come to the front. Nothing was done.")
    person = before if before != window else in_front["window"]
    if person and person != window:
        gave_way.update(person=person, app=window)
    gave_way["keys"] = False


# The acts whose call was stopped, by request id. The lines are read on a thread of their own, since a held key or a long text keeps this
# one busy for seconds.
stopped_acts = set()
# The act that is being done, and whose it is where it works with the person's own mouse or keyboard (the number of the sign that names them, src/pill.mjs).
current_act = {"id": None, "owner": None}
# The newest word about the sign, and the last owner the person stopped: nothing older is taken up, and nothing more is done or shown for that one.
sign = {"newest": 0, "stopped": 0}


def begin_act(message):
    keys = message.get("keys")
    owner = message.get("owner") if message.get("cmd") == "screen_input" else keys if isinstance(keys, int) else None
    # An attached edit is stopped by its own sign even before the request id
    # comes back from the host. It still has to ask for the real keyboard.
    current_act.update(id=message.get("id"), owner=owner, editOwner=message.get("editOwner") if keys == "ask" else None)


def require_sign():
    if pill.lost(current_act["owner"]):
        fail("sign_lost", "The sign that says who uses the screen went away. Look at the screen again.")


def stopped():
    if pill.lost(current_act["owner"]):
        return True
    if current_act.get("editOwner") and current_act["editOwner"] == sign["stopped"]:
        return True
    return current_act["id"] in stopped_acts or (current_act["owner"] is not None and current_act["owner"] <= sign["stopped"])


def hold(seconds):
    """Holds a key or a button for this long, or until its call is stopped."""
    end = time.monotonic() + seconds
    while not stopped():
        left = end - time.monotonic()
        if left <= 0:
            return
        time.sleep(min(left, 0.05))


def release_keys():
    while held_keys:
        send("keyup", held_keys.pop())


def holding(combo, body):
    try:
        for part in [part for part in (combo or "").split("+") if part]:
            if stopped():
                return
            held_keys.append(part)
            send("keydown", part)
        body()
    finally:
        release_keys()


def click_real(x, y, button, count, combo, duration):
    if stopped():
        return
    number = BUTTONS.get(button)
    if number is None:
        fail("invalid_argument", f"Unsupported button {button}")
    pill.stand_clear((x, y))
    send("mousemove", "--sync", int(x), int(y))

    def press():
        for _ in range(max(1, int(count))):
            if stopped():
                return
            send("mousedown", number)
            hold(max(0.015, min(float(duration or 0), 10)))
            send("mouseup", number)
            time.sleep(0.03)

    holding(combo, press)


def drag_real(x, y, to_x, to_y):
    if stopped():
        return
    pill.stand_clear((x, y), (to_x, to_y))
    send("mousemove", "--sync", int(x), int(y))
    if stopped():
        return
    send("mousedown", 1)
    try:
        for step in range(1, 13):
            if stopped():
                return
            send("mousemove", int(x + (to_x - x) * step / 12), int(y + (to_y - y) * step / 12))
            time.sleep(0.01)
        hold(0.1)
    finally:
        send("mouseup", 1)


def wheel_real(x, y, direction, pages):
    if stopped():
        return
    button = {"up": 4, "down": 5, "left": 6, "right": 7}.get(direction)
    if button is None:
        fail("invalid_argument", f"Unsupported scroll direction {direction}")
    pill.stand_clear((x, y))
    send("mousemove", "--sync", int(x), int(y))
    remaining = max(1, min(200, round(float(pages or 1) * 5)))
    while remaining and not stopped():
        batch = min(5, remaining)
        send("click", "--repeat", batch, "--delay", 8, button)
        remaining -= batch


def type_real(text):
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    for index, line in enumerate(lines):
        if index and not stopped():
            send("key", "Return")
        # A piece at a time, so that a long text ends soon after its call is stopped.
        for start in range(0, len(line), 40):
            if stopped():
                return
            send("type", "--delay", 12, "--", line[start:start + 40])


def press_real(combo, duration):
    holding(combo, lambda: hold(max(0.02, min(float(duration or 0), 10))))


def writes_text(combo):
    parts = [part for part in (combo or "").split("+") if part]
    modifiers = {part.lower() for part in parts[:-1]}
    key = parts[-1] if parts else ""
    if "ctrl" in modifiers:
        return key.lower() == "v"
    if modifiers & {"alt", "super"}:
        return False
    return len(key) == 1 or key in ("space", "Insert")


# ---- acts on an attached app


def is_text_field(node):
    return is_secure(node) or "editable" in state_names(node)


def select_item(node):
    parent = safe(node.get_parent)
    try:
        return bool(parent and Atspi.Selection.select_child(parent, node.get_index_in_parent()))
    except Exception:
        return False


def do_press(node):
    if safe(node.get_role_name) in ITEM_ROLES:
        return select_item(node)
    names = action_names(node)
    folded = [name.casefold() for name in names]
    for wanted in PRESS_ACTIONS:
        if wanted.casefold() in folded:
            return bool(node.do_action(folded.index(wanted.casefold())))
    return False


def act_named(node, wanted):
    """Does the first of these actions that the element offers. False when it offers none, or did not take it."""
    folded = [name.casefold() for name in action_names(node)]
    found = next((name for name in wanted if name in folded), None)
    return found is not None and bool(safe(lambda: node.do_action(folded.index(found))))


def no_way(app, what):
    """An attached app never uses the person's mouse. Said before anything is done; the foreground is the agent's own choice."""
    fail("no_background_way", f"{app.get('displayName')} doesn't take {what} in the background. Nothing was done.")


def at_point(app, x, y):
    """The elements that are shown at a place on the screen, the smallest first."""
    found = []
    for item, depth, _ in walk_tree(app):
        rect = extents(item)
        if rect and rect["width"] > 0 and rect["x"] <= x < rect["x"] + rect["width"] and rect["y"] <= y < rect["y"] + rect["height"] and "showing" in state_names(item):
            found.append((rect["width"] * rect["height"], -depth, len(found), item))
    return [item for *_, item in sorted(found, key=lambda entry: entry[:3])]


def text_place(node, x, y):
    """Which character of a text is at a place on the screen, or None."""
    offset = safe(lambda: Atspi.Text.get_offset_at_point(node, int(x), int(y), Atspi.CoordType.SCREEN))
    return offset if isinstance(offset, int) and offset >= 0 else None


def mark_text(app, node, start, end):
    """Selects from one character to another, or puts the caret there, and keeps the field as the one typing goes to."""
    refuse_secure(node)
    for _ in range(int(safe(lambda: Atspi.Text.get_n_selections(node)) or 0)):
        safe(lambda: Atspi.Text.remove_selection(node, 0))
    done = safe(lambda: node.set_caret_offset(start)) if start == end else safe(lambda: node.add_selection(min(start, end), max(start, end)))
    if done and is_text_field(node):
        chosen[app["id"]] = node
    return bool(done)


def click(app, message):
    x, y = message.get("x") or 0, message.get("y") or 0
    button, count, combo, duration = message.get("button") or "left", int(message.get("count") or 1), message.get("combo"), message.get("duration") or 0
    left = button in ("left", "l")
    named = element_at(app, int(message["elementIndex"])) if message.get("elementIndex") is not None else None
    there = [named] if named is not None else at_point(app, x, y)
    if combo or duration:
        no_way(app, "a click with a key held" if combo else "a held click")
    if left and count == 1:
        wanted = [name.casefold() for name in PRESS_ACTIONS]
        node = named or next((item for item in there if safe(item.get_role_name) in ITEM_ROLES or is_text_field(item) or any(name.casefold() in wanted for name in action_names(item))), None)
        if node is not None and is_text_field(node):
            chosen[app["id"]] = node
            if active_window() is not None and active_window() == window_of(app, title_of(app)):
                # It has the keys already: the field gets them, and the caret goes where the point is.
                safe(node.grab_focus)
                place = None if named is not None or is_secure(node) else text_place(node, x, y)
                if place is not None:
                    mark_text(app, node, place, place)
            return "background"
        if node is not None and do_press(node):
            chosen.pop(app["id"], None)
            return "background"
        no_way(app, "this click")
    if button in ("right", "r") and count == 1:
        # Asked of the innermost first: a web page's own element, then what holds it.
        if any(act_named(node, MENU_ACTIONS) for node in there):
            return "background"
        no_way(app, "a right click")
    if left and count == 2:
        node = next((item for item in there if safe(item.get_role_name) in ITEM_ROLES), None)
        if node is not None and any(name.casefold() in OPEN_ACTIONS for name in action_names(node)):
            select_item(node)
            if act_named(node, OPEN_ACTIONS):
                return "background"
    if left and count in (2, 3) and named is None:
        node = next((item for item in there if is_text_field(item) and not is_secure(item)), None)
        place = None if node is None else text_place(node, x, y)
        if place is not None:
            size = Atspi.TextGranularity.WORD if count == 2 else Atspi.TextGranularity.LINE
            part = safe(lambda: Atspi.Text.get_string_at_offset(node, place, size))
            if part is not None and part.end_offset > part.start_offset:
                marked = full_text(node)[part.start_offset:part.end_offset]
                if mark_text(app, node, part.start_offset, part.end_offset - (len(marked) - len(marked.rstrip()) if marked.strip() else 0)):
                    return "background"
    no_way(app, {2: "a double click", 3: "a triple click"}.get(count, "these clicks") + " there" if left else "this kind of click")


def drag(app, message):
    """A drag over a text selects it. Any other goes by where the real pointer is, which stays the person's."""
    x, y, to_x, to_y = message["fromX"], message["fromY"], message["toX"], message["toY"]
    node = next((item for item in at_point(app, x, y) if is_text_field(item) and not is_secure(item)), None)
    if node is not None:
        start, end = text_place(node, x, y), text_place(node, to_x, to_y)
        if start is not None and end is not None and start != end and mark_text(app, node, start, end):
            return "background"
    no_way(app, "this drag")


def typing_target(app):
    node = chosen.get(app["id"])
    if node is not None:
        try:
            # It stays the chosen field while it is scrolled out of sight; only a field that is gone is forgotten.
            if not node.get_state_set().contains(Atspi.StateType.DEFUNCT) and node.get_role_name():
                return node
        except Exception:
            pass
        chosen.pop(app["id"], None)
    for item, _, _ in walk_tree(app):
        if "focused" in state_names(item) and is_text_field(item):
            return item
    return None


def replace_selection(app, node, value):
    """Puts `value` where the field's caret or selection is, through its own text interface. True when the app took it, also where it made something else of
    it (`made`: what the field holds then). False only while nothing in the field has changed: the typing is then left to the foreground, where the app
    itself knows the place, and can't come twice. A part done, or a Stop in between, is a failure that says what the field holds."""
    before = full_text(node)
    try:
        start = end = Atspi.Text.get_caret_offset(node)
        if Atspi.Text.get_n_selections(node) > 0:
            marked = Atspi.Text.get_selection(node, 0)
            start, end = marked.start_offset, marked.end_offset
    except Exception:
        return False
    if start < 0 or end < start or end > len(before):
        if before:
            return False
        start = end = 0
    wanted = before[:start] + value + before[end:]
    if wanted == before:
        return True

    marked, cut = before[start:end], before[:start] + before[end:]

    def put(text):
        return safe(lambda: Atspi.EditableText.insert_text(node, start, text, len(text.encode("utf-8"))))

    def failed_edit():
        """Restore once. Stop may arrive during the last check or the restoration itself."""
        if full_text(node) == cut != before:
            put(marked)
            until(lambda: full_text(node) == before, 0.4)
        now = full_text(node)
        code, why = ("stopped", "The call was stopped.") if stopped() else ("not_editable", "The app didn't take the text.")
        if now == before:
            fail(code, f"{why} The field is as it was.")
        fail(code, f"{why} The field holds {json.dumps(now[:300], ensure_ascii=False)} now.", holds=now[:2000])

    def go_on():
        """Before each write: none begins after a Stop."""
        if stopped():
            failed_edit()

    def taken():
        if until(lambda: full_text(node) == wanted, 0.4):
            safe(lambda: node.set_caret_offset(start + len(value)))
            return True
        # (The driver's own deletion is no sign that the app took anything.)
        now = full_text(node)
        if now in (before, left):
            return False
        made["holds"] = now if now.strip() != wanted.strip() else None
        return True

    left = before
    if marked:
        go_on()
        safe(lambda: Atspi.EditableText.delete_text(node, start, end))
        until(lambda: full_text(node) != before, 0.4)
        left = full_text(node)
    if left != before or not marked:
        go_on()
        if put(value) is not False and taken():
            return True
    # Browsers take a field's whole text, not an insertion.
    go_on()
    safe(lambda: node.set_text_contents(wanted))
    if taken():
        return True
    if left != before:
        failed_edit()
    tried[app["id"]] = (node, before)
    return False


# What the app made of a text it took in the background, where that isn't what was put there; and by app the field a try changed nothing in, with what it held.
made = {"holds": None, "taken": None}
tried = {}


def taken_late(app):
    """The field that hadn't changed has by now: the app was only slow, and typing in front would bring the text twice."""
    node, before = tried.pop(app["id"], (None, None))
    now = None if node is None else full_text(node)
    if now is None or now == before:
        return False
    made["holds"] = now
    return True


def need_keyboard(app, keys):
    """The app takes this in no other way: it has to come forward and be typed into. Its client takes the screen for that first (`ask`), under its session's name."""
    if keys != "ask":
        return
    need_pointer()
    window = window_of(app, title_of(app))
    place = dict(line.split("=", 1) for line in run(["xdotool", "getwindowgeometry", "--shell", window], check=False).stdout.splitlines() if "=" in line) if window else {}
    there = None
    if "WIDTH" in place:
        x, y = int(place["X"]) + int(place["WIDTH"]) / 2, int(place["Y"]) + int(place["HEIGHT"]) / 2
        there = next((one["id"] for one in screen_displays() if one["x"] <= x < one["x"] + one["width"] and one["y"] <= y < one["y"] + one["height"]), None)
    fail("needs_screen", f"{app.get('displayName')} has to come forward for this. Nothing was done.", display=there)


def type_text(app, value, keys=None):
    if not value:
        return "background"
    node = typing_target(app)
    refuse_secure(node)
    # (`keys` is an owner: this was asked before, the background try is behind it.)
    if not isinstance(keys, int):
        tried.pop(app["id"], None)
        if node is not None and "editable" in state_names(node) and replace_selection(app, node, value):
            return "background"
        need_keyboard(app, keys)
    if taken_late(app):
        return "background"
    bring_forward(app)
    if node is not None:
        safe(node.grab_focus)
        time.sleep(0.05)
    type_real(value)
    gave_way["keys"] = True
    return "foreground"


def seeing_paste(node, send):
    """Sends the keys of a paste and waits until the field with the focus has changed. A field that can't be read tells nothing: its app has a second then."""
    def state():
        return safe(lambda: (int(node.get_character_count()), Atspi.Text.get_caret_offset(node), full_text(node)))
    before = None if node is None else state()
    send()
    if before is None:
        hold(1)
        made["taken"] = False
    else:
        made["taken"] = bool(until(lambda: stopped() or state() not in (None, before), 2)) and not stopped()


def press_key(app, combo, duration, keys=None, paste=False):
    node = typing_target(app)
    if writes_text(combo):
        refuse_secure(node)
    asked = isinstance(keys, int)
    if not asked:
        tried.pop(app["id"], None)
    if not asked and node is not None and not duration and "editable" in state_names(node):
        key = (combo or "").casefold()
        if key == "ctrl+a":
            if safe(lambda: Atspi.Text.get_n_selections(node)):
                safe(lambda: Atspi.Text.remove_selection(node, 0))
            if safe(lambda: node.add_selection(0, len(full_text(node)))):
                return "background"
        # (A formatted text of the script's is more than its words: the app itself takes it.)
        if key == "ctrl+v" and not (paste and kept["ours"] and kept["ours"][0] == "text/html"):
            text = clipboard_text()
            if text and replace_selection(app, node, text):
                return "background"
        if key == "return" and node.get_state_set().contains(Atspi.StateType.MULTI_LINE) and replace_selection(app, node, "\n"):
            return "background"
    need_keyboard(app, keys)
    if taken_late(app):
        return "background"
    bring_forward(app)
    if app["id"] in chosen and node is not None:
        safe(node.grab_focus)
        time.sleep(0.05)
    if paste:
        seeing_paste(node, lambda: press_real(combo, duration))
    else:
        press_real(combo, duration)
    gave_way["keys"] = not keeps_front(combo)
    return "foreground"


def scroll(app, message):
    direction, pages = message.get("direction") or "down", float(message.get("pages") or 1)
    x, y = message.get("x") or 0, message.get("y") or 0
    vertical = direction in ("up", "down")
    start = element_at(app, int(message["elementIndex"])) if message.get("elementIndex") is not None else None
    # The scroll bar of the innermost scrolled area that holds the element or the point.
    areas = []
    node = start
    while node is not None and len(areas) < 60:
        areas.append(node)
        node = safe(node.get_parent)
    if start is None:
        items = walk_tree(app)
        inside = [item for item, _, _ in items if (rect := extents(item)) and rect["width"] > 0 and rect["x"] <= x < rect["x"] + rect["width"] and rect["y"] <= y < rect["y"] + rect["height"]]
        areas = list(reversed(inside))
    for area in areas:
        # A web page offers scrolling as actions of its own.
        names = action_names(area)
        wanted = f"scroll{direction.capitalize()}"
        if wanted in names:
            done = []
            for _ in range(max(1, min(50, round(pages)))):
                if stopped():
                    return "background"
                done.append(safe(lambda: area.do_action(names.index(wanted))))
            if any(done):
                return "background"
        for index in range(min(safe(area.get_child_count) or 0, 50)):
            bar = safe(lambda: area.get_child_at_index(index))
            if bar is None or safe(bar.get_role_name) != "scroll bar":
                continue
            upright = bar.get_state_set().contains(Atspi.StateType.VERTICAL)
            if upright != vertical:
                continue
            try:
                low, high, now = Atspi.Value.get_minimum_value(bar), Atspi.Value.get_maximum_value(bar), Atspi.Value.get_current_value(bar)
                rect = extents(area)
                page = rect["height" if vertical else "width"]
                # GTK counts the bar's range in pixels of content, up to its end less one page.
                step = pages * page * (1 if direction in ("down", "right") else -1)
                wanted = max(low, min(high, now + step))
                Atspi.Value.set_current_value(bar, wanted)
                if wanted == now or until(lambda: Atspi.Value.get_current_value(bar) != now, 0.4):
                    return "background"
            except Exception:
                continue
    no_way(app, "a scroll there")


def set_value(app, index, value):
    node = element_at(app, index)
    refuse_secure(node)
    if "editable" in state_names(node):
        if stopped():
            fail("stopped", "The call was stopped.")
        ok = safe(lambda: node.set_text_contents(value))
        if until(lambda: full_text(node) == value, 0.8):
            return "background"
        fail("not_editable", "Element value did not change" if ok else f"Element {index} did not accept a new value")
    if stopped():
        fail("stopped", "The call was stopped.")
    try:
        wanted, before = float(value), Atspi.Value.get_current_value(node)
        Atspi.Value.set_current_value(node, wanted)
        # A bar that only shows how far something is takes the call and stays as it is.
        taken = wanted == before or until(lambda: Atspi.Value.get_current_value(node) != before, 0.4)
    except Exception:
        fail("not_editable", f"Element {index} did not accept a new value")
    if not taken:
        fail("not_editable", "Element value did not change")
    return "background"


def locate_span(haystack, needle, prefix, suffix):
    found = []
    at = haystack.find(needle)
    while at >= 0:
        if (prefix is None or haystack[:at].endswith(prefix)) and (suffix is None or haystack[at + len(needle):].startswith(suffix)):
            found.append(at)
        at = haystack.find(needle, at + 1)
    if not found:
        fail("text_not_found", f"No match for {needle!r}")
    if len(found) > 1:
        fail("ambiguous_match", f"More than one match for {needle!r}")
    return found[0], found[0] + len(needle)


def select_text(app, message):
    index = int(message["elementIndex"])
    node = element_at(app, index)
    refuse_secure(node)
    start, end = locate_span(full_text(node), message.get("text") or "", message.get("prefix"), message.get("suffix"))
    for _ in range(int(safe(lambda: Atspi.Text.get_n_selections(node)) or 0)):
        safe(lambda: Atspi.Text.remove_selection(node, 0))
    mode = message.get("selectionType") or "text"
    if mode == "text":
        if not node.add_selection(start, end):
            fail("not_editable", "The element rejected the text selection")
    else:
        node.set_caret_offset(start if mode == "cursor_before" else end)
    if is_text_field(node):
        chosen[app["id"]] = node
    return {"start": start, "end": end, "caret": start if mode == "cursor_before" else end, "how": "background"}


def secondary(app, index, action):
    node = element_at(app, index)
    names = action_names(node)
    folded = [name.casefold() for name in names]
    if action.casefold() not in folded:
        fail("unknown_action", f"Element {index} exposes {names}, not {action}")
    if not node.do_action(folded.index(action.casefold())):
        fail("action_failed", f"Action {action} returned false")
    return "background"


# ---- clipboard


# What the person had copied, in every form it was offered in, when the clipboard was last asked for, under the number the answer gave it. Let go of once it is
# back there. (The numbers begin at the time, so that one an earlier driver gave means nothing here.) `ours`: a form of the script's own text, and its data.
kept = {"number": int(time.time()), "forms": None, "whole": True, "ours": None}
KEPT_FILES = "x-special/gnome-copied-files"
KEPT_KINDS = ("image/png", "text/uri-list", "image/jpeg", "image/bmp", "image/tiff", "text/html")


def plain_kind(kind):
    return kind in ("UTF8_STRING", "STRING") or kind.startswith("text/plain")


def clipboard_form(kind, timeout=10):
    try:
        done = subprocess.run(["xclip", "-selection", "clipboard", "-t", kind, "-o"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)
    except subprocess.TimeoutExpired:
        return None
    return None if done.returncode else done.stdout


def keep_clipboard():
    kept.update(number=kept["number"] + 1, forms=None, whole=True)
    offered = [one.strip() for one in run(["xclip", "-selection", "clipboard", "-t", "TARGETS", "-o"], check=False).stdout.splitlines()]
    # (The rest are X's own questions, not forms of what was copied.) What most takers ask for comes first: an app can take long to make them all.
    forms = sorted({one for one in offered if "/" in one or plain_kind(one)}, key=lambda one: (one != KEPT_FILES, not plain_kind(one), one not in KEPT_KINDS))
    end, found, read = time.monotonic() + 5, {}, False
    for kind in forms:
        left = end - time.monotonic()
        data = clipboard_form(kind, left) if left > 0 else None
        read = read or data is not None
        if data:
            found[kind] = data
        elif left <= 0 or time.monotonic() >= end:
            kept["whole"] = False
    if forms and not read:
        fail("clipboard_unavailable", "What the person has copied can't be read now, and a paste would lose it. Nothing was pasted; type the text instead.")
    kept["forms"] = found or None
    return bool(found)


def hold_clipboard(forms):
    """Has a process of its own offer them all. True once it does."""
    try:
        child = subprocess.Popen([sys.executable, os.path.abspath(__file__), "--clipboard"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True, env={**os.environ, "GDK_BACKEND": "x11"})
        child.stdin.write(json.dumps({kind: base64.b64encode(data).decode("ascii") for kind, data in forms.items()}).encode("ascii"))
        child.stdin.close()
        said = child.stdout.readline().strip()
        child.stdout.close()
        if said == b"ready":
            return True
        child.wait(timeout=2)
    except (OSError, subprocess.TimeoutExpired):
        pass
    return False


def own_clipboard(forms):
    """Puts these forms on the clipboard. False when only one of them could be: xclip offers one at a time. It is enough for a plain text, and stands in where
    GTK 3 isn't there."""
    if not all(plain_kind(kind) for kind in forms) and hold_clipboard(forms):
        return True
    plain = next((one for one in ("UTF8_STRING", "STRING") if one in forms), next((one for one in forms if plain_kind(one)), None))
    kind = KEPT_FILES if KEPT_FILES in forms else plain or next((one for one in KEPT_KINDS if one in forms), next(iter(forms)))
    proc = subprocess.Popen(["xclip", "-selection", "clipboard", "-t", kind], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        proc.communicate(forms[kind], timeout=2)
    except subprocess.TimeoutExpired:
        proc.kill()
        fail("clipboard_unavailable", "xclip did not take the text")
    if proc.returncode not in (0, None):
        fail("clipboard_unavailable", "xclip failed")
    return all(one == kind or (plain_kind(one) and plain_kind(kind)) for one in forms)


def clipboard_process():
    """Holds the clipboard, in all the forms it is given, until something else is copied. It outlives the driver, as a copy outlives what was done after it."""
    given = {kind: base64.b64decode(data) for kind, data in json.loads(sys.stdin.read()).items()}
    gi.require_version("Gtk", "3.0")
    from gi.repository import Gdk, Gtk
    if not Gtk.init_check([])[0]:
        return
    board, window, kinds = Gdk.atom_intern("CLIPBOARD", False), Gtk.Invisible(), list(given)
    window.realize()
    for number, kind in enumerate(kinds):
        Gtk.selection_add_target(window, board, Gdk.atom_intern(kind, False), number)
    window.connect("selection-get", lambda _window, asked, number, _time: asked.set(asked.get_target(), 8, given[kinds[number]]))
    window.connect("selection-clear-event", lambda *_: Gtk.main_quit())
    if not Gtk.selection_owner_set(window, board, Gdk.CURRENT_TIME):
        return
    Gdk.Display.get_default().sync()
    print("ready", flush=True)
    Gtk.main()


def clipboard_text():
    return run(["xclip", "-selection", "clipboard", "-o"], check=False).stdout if which("xclip") else ""


def clipboard_get():
    if not which("xclip"):
        return {"text": "", "html": "", "markdown": "", "format": "text"}
    whole = {"kept": kept["number"], "rich": any(not plain_kind(kind) for kind in kept["forms"])} if keep_clipboard() else {}
    text = clipboard_text()
    html = run(["xclip", "-selection", "clipboard", "-t", "text/html", "-o"], check=False).stdout
    return {"text": text, "html": html, "markdown": "", "format": "text", **whole}


def preserve_edge_spaces(fragment):
    core = fragment.strip(" ")
    if not core or core == fragment:
        return fragment
    lead = len(fragment) - len(fragment.lstrip(" "))
    trail = len(fragment) - len(fragment.rstrip(" "))
    span = lambda count: f'<span style="white-space:pre">{" " * count}</span>' if count else ""
    return span(lead) + core + span(trail)


def clipboard_set(data):
    """What came of it: "whole"; "part" when not everything the person had copied could be put back; "newer" when nothing was put back over a newer copy."""
    if not which("xclip"):
        fail("clipboard_unavailable", "xclip is not installed")
    if data.get("over") is not None:
        kind, ours = kept["ours"] or ("UTF8_STRING", data["over"].encode("utf-8"))
        there = clipboard_form(kind)
        # (Nothing at all on it is no newer copy.)
        if there != ours and (there or clipboard_form("TARGETS")):
            # (Only the copy that was meant is let go of.)
            if data.get("kept") == kept["number"]:
                kept["forms"] = None
            return "newer"
    if data.get("kept") is not None and data["kept"] == kept["number"]:
        # (Let go of once it is there: one that couldn't be put back is tried again.)
        whole = kept["forms"] is None or (own_clipboard(kept["forms"]) and kept["whole"])
        kept["forms"] = None
        return "whole" if whole else "part"
    html = data.get("html") or ""
    text = (data.get("text") or "").encode("utf-8")
    if data.get("format") in ("html", "md") and html:
        forms = {"text/html": preserve_edge_spaces(html).encode("utf-8"), **({"UTF8_STRING": text, "text/plain;charset=utf-8": text} if text else {})}
        # Without GTK the formatted one is what a paste is for.
        if not own_clipboard(forms):
            own_clipboard({"text/html": forms["text/html"]})
        kept["ours"] = ("text/html", forms["text/html"])
    else:
        own_clipboard({"UTF8_STRING": text})
        kept["ours"] = ("UTF8_STRING", text)
    return "part" if data.get("rich") else "whole"


# ---- foreground mode: no app attached


def app_for_window(window):
    if not window:
        return None
    pid = run(["xdotool", "getwindowpid", window], check=False).stdout.strip()
    if not pid.isdigit():
        return None
    app = next((item for item in running_apps() if item["pid"] == int(pid)), None)
    command = command_of(int(pid))
    return app or {"id": identity(int(pid), ""), "displayName": run(["xdotool", "getwindowname", window], check=False).stdout.strip() or os.path.basename(command[0] if command else ""), "path": " ".join(command), "isRunning": True, "pid": int(pid)}


# ---- the pill: who is using this computer, and the person's Stop (src/pill.mjs)
#
# It is drawn by a second process of this file (`driver.py --pill`), since GTK wants a loop of its own while this one is busy with an act for seconds. It
# goes when this process does. X11 alone: its window lies over all others, takes no focus, and lets every click through but the ones on Stop. X11 has no way
# to leave a window out of a picture of the screen, so there it is seen in them. Without GTK 3 for Python there is none.


class Pill:
    def __init__(self):
        self.child = None
        self.owner = self.lost_owner = 0
        self.lock = threading.Lock()
        self.shown = False
        self.answers = queue.Queue()
        self.window = 0
        self.off = False
        self.pointers = {}
        self.paintings = {}
        self.motion = None
        self.sent_slots = set()

    def prepare_pointer(self, event):
        if not isinstance(event, dict):
            return
        if "motion" in event:
            self.motion = event.pop("motion")
        for slot, pictures in event.pop("install", {}).items():
            self.paintings[slot] = pictures
            self.sent_slots.discard(slot)

    def start(self):
        if wayland():
            return False
        if self.child is None or self.child.poll() is not None:
            if self.child is not None:
                self.exited(self.child)
            self.answers = queue.Queue()
            self.sent_slots.clear()
            # Out of the accessibility tree: the pill is no app's window, and is never found as one.
            self.child = subprocess.Popen([sys.executable, os.path.abspath(__file__), "--pill"], env={**os.environ, "NO_AT_BRIDGE": "1"}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
            threading.Thread(target=self.listen, args=(self.child, self.answers), daemon=True).start()
            if self.answer(10) != "ready":
                self.end()
                return False
        return True

    def end(self):
        """A drawing process that doesn't draw is none: the next word about the sign starts another."""
        self.shown, self.window = False, 0
        self.child.kill()
        self.child.wait()

    def listen(self, child, answers):
        for line in child.stdout:
            if line.startswith("pressed "):
                self.shown = False
                person_stopped(int(line.split()[1]))
            else:
                answers.put(line.strip())
        self.exited(child)
        answers.put("")

    def exited(self, child):
        # A late EOF from an old child cannot take away a newer sign.
        with self.lock:
            if child is not self.child:
                return
            self.shown, self.window = False, 0
            self.pointers = {}
            owner = self.owner
            if owner:
                self.lost_owner = max(self.lost_owner, owner)
                self.owner = 0
        if owner:
            write_line({"event": "sign_lost", "owner": owner})

    def lost(self, owner):
        if not owner:
            return False
        child = self.child
        if self.owner == owner and child.poll() is not None:
            self.exited(child)
        return owner <= self.lost_owner

    def answer(self, seconds):
        try:
            return self.answers.get(timeout=seconds)
        except queue.Empty:
            return ""

    def place(self):
        """Where its window is on the screen, its shadow with it, while it is there."""
        if not self.shown or not self.window:
            return None
        Gdk, GdkX11 = gdk()
        window = GdkX11.X11Window.foreign_new_for_display(Gdk.Display.get_default(), self.window)
        if window is None or not window.is_viewable():
            return None
        _, x, y = window.get_origin()
        return x, y, window.get_width(), window.get_height()

    def tell(self, **message):
        """Returns what the drawing process says once it has done it, on the screen itself too."""
        try:
            self.child.stdin.write(json.dumps(message) + "\n")
            self.child.stdin.flush()
        except (OSError, ValueError):
            return ""
        return self.answer(2)

    def show(self, message):
        owner = message["owner"]
        if not self.lost(owner) and self.start() and owner > self.lost_owner:
            self.shown = True
            said = self.tell(show={key: message.get(key) for key in ("owner", "name", "color", "darkColor", "display", "seconds", "card")})
            if said.startswith("{"):
                answer = json.loads(said)
                with self.lock:
                    if self.shown and answer.get("windows") and self.child.poll() is None:
                        self.owner, self.window = owner, answer["windows"][0]
                        return answer
            self.end()
        return {"windows": []}

    def pointer(self, event, ref=None):
        if not event or wayland() or not display():
            return
        if ref:
            event = {**event, "window": ref}
        if not self.pointers and not event.get("window"):
            return
        try:
            if self.child is None and (not importlib.util.find_spec("Xlib") or not importlib.util.find_spec("cairo")):
                return
            if self.start():
                missing = {str(event[key]) for key in ("day", "night") if key in event} - self.sent_slots
                if missing:
                    event = {**event, "install": {slot: self.paintings[slot] for slot in missing}}
                    if not self.sent_slots:
                        event["motion"] = self.motion
                reply = self.tell(pointer=event)
                if reply.startswith("{"):
                    self.pointers = json.loads(reply)
                    self.sent_slots.update(missing)
        except (OSError, ValueError):
            pass

    def hide(self):
        self.owner = 0
        if self.shown:
            self.shown = False
            self.tell(hide=True)

    def card(self, place):
        if self.shown:
            self.tell(card=place)

    def stand_clear(self, *points):
        """An act is about to look up or press these places: the pill is off them when this returns, or not there at all while it lasts."""
        if self.shown:
            self.off = self.tell(clear=[[float(x), float(y)] for x, y in points]) == "away"

    def back(self):
        """The act is over: one that found no place is there again."""
        if self.off:
            self.stand_clear()


pill = Pill()


def person_stopped(owner):
    """The person pressed Stop on this one's sign. The act of theirs that runs ends by `stopped`; another session's goes on."""
    sign["stopped"] = max(sign["stopped"], owner)
    write_line({"event": "stop_pressed", "owner": owner})


def sign_is(message):
    """Who uses the screen now, or nobody. An older word than the newest one heard changes nothing, and one that was stopped is not named again."""
    number, owner = message.get("number") or 0, message.get("owner")
    if number and number <= sign["newest"]:
        return {"applied": False}
    sign["newest"] = number
    if not owner or (message.get("seconds") or 0) <= 0 or owner <= sign["stopped"]:
        pill.hide()
        return {"applied": not owner, "stopped": bool(owner and owner <= sign["stopped"])}
    # (No window, no sign: whoever needs it doesn't have it.)
    drawn = pill.show(message)
    return {"applied": bool(drawn["windows"]), **drawn}


def pill_place(area, width, height, top, card, points):
    """As the other systems' drivers place it: at the top centre, below the host's open card, off the places an act is for. None where there is no such place."""
    x, y, wide, _ = area
    home = [x + (wide - width) // 2, y + top]
    if card and home[0] - 8 < card[0] + card[2] and card[0] < home[0] + width + 8 and home[1] - 8 < card[1] + card[3] and card[1] < home[1] + height + 8:
        home[1] = int(card[1] + card[3]) + 8
    for up in (home[1], home[1] + 120):
        for left in (home[0], x + 16, x + wide - 16 - width):
            if not any(left - 12 <= px < left + width + 12 and up - 12 <= py < up + height + 12 for px, py in points):
                return [left, up]
    return None


def pill_colors(given):
    """The ground and the words on it: white, on the colour made as much darker as they need to be read, or dark ones on a colour that is nearly white."""
    def light(color):
        parts = [value / 255 / 12.92 if value / 255 <= 0.04045 else ((value / 255 + 0.055) / 1.055) ** 2.4 for value in color]
        return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]
    try:
        color = [int(given[index:index + 2], 16) for index in (1, 3, 5)]
    except (TypeError, ValueError):
        color = [0x17, 0x67, 0xD2]
    if light(color) > 0.7:
        return color, (20, 20, 20), light(color)
    ground, keep = color, 1.0
    while 1.05 / (light(ground) + 0.05) < 4.5 and keep > 0:
        keep -= 0.02
        ground = [int(value * keep) for value in color]
    return ground, (255, 255, 255), light(ground)


def pointer_plates(encoded):
    import cairo
    from io import BytesIO
    return [cairo.ImageSurface.create_from_png(BytesIO(base64.b64decode(image))) for image in encoded]


def pointer_sample(tracks, kind, ms, reduce, delta):
    import math
    if kind == "move":
        kind = "short" if math.hypot(*delta) < 150 else "long"
    rows = tracks[("quiet-" if reduce else "") + kind]
    change = None
    for row in reversed(rows):
        if row["ms"] <= ms:
            return row, change
        change = row["ms"]
    return rows[0], change


def pointer_offset(pose, delta):
    dx, dy = delta
    k, arc = pose.get("progress", 1), pose.get("arc", 0)
    return dx*k - dy*arc, dy*k + dx*arc


def pointer_stamp(c, images, pose, delta, scale):
    import math
    direction = math.atan2(delta[1], delta[0])
    turn = direction + math.pi*.75
    rotation = max(-1.15, min(1.15, .62*math.atan2(math.sin(turn), math.cos(turn))))
    c.translate(pose.get("x", 0), pose.get("y", 0))
    stretch = pose.get("stretch", 0)
    if stretch:
        c.rotate(direction)
        c.scale(1+stretch, 1-.7*stretch)
        c.rotate(-direction)
    c.rotate(pose.get("angle", 0) + pose.get("turn", 0)*rotation + (-1 if delta[0] < 0 else 1)*pose.get("tip", 0))
    c.scale(*([pose.get("size", 1)]*2))
    base = 5*max(0, min(2, math.ceil(scale)-1))
    for layer, alpha in pose["layers"]:
        image = images[layer + base if layer < 5 else layer]
        origin, width = (-3, 32) if layer < 5 else (-16, 56)
        c.save()
        c.translate(origin, origin)
        c.scale(width/image.get_width(), width/image.get_height())
        c.set_source_surface(image)
        c.paint_with_alpha(alpha)
        c.restore()


def pointer_shape(surface):
    # A bare X server has one bit of opacity per pixel. Preserve soft light
    # by its coverage, without ever sampling the window or desktop underneath.
    # Convert the retained premultiplied colours back to opaque X pixels.
    levels = ((8, 136, 40, 168), (200, 72, 232, 104), (56, 184, 24, 152), (248, 120, 216, 88))
    surface.flush()
    data = surface.get_data()
    alpha = 3 if sys.byteorder == "little" else 0
    stride = surface.get_stride()
    for y in range(surface.get_height()):
        row = levels[y % 4]
        start = stride*y
        for i in range(start, start + 4*surface.get_width(), 4):
            a = data[i+alpha]
            if a == 0 or a == 255:
                continue
            if a <= row[(i-start)//4 % 4]:
                data[i:i+4] = b"\0\0\0\0"
            else:
                for j in range(i, i+4):
                    data[j] = min(255, (255*data[j] + a//2)//a)
    surface.mark_dirty()


def pointer_pictures(folder):
    import cairo
    proof = json.load(sys.stdin)
    art = {int(i): pointer_plates(data) for i, data in proof["install"].items()}
    for i, cell in enumerate(proof["cells"]):
        s, delta = cell["scale"], cell.get("delta", [0, 0])
        pose, _ = pointer_sample(proof["motion"], cell["kind"], cell["ms"], cell.get("reduce"), delta)
        surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, cell["width"]*s, cell["height"]*s)
        c = cairo.Context(surface)
        c.scale(s, s)
        dx, dy = pointer_offset(pose, delta)
        c.translate(cell["x"]+dx, cell["y"]+dy)
        c.scale(cell.get("flip", 1), 1)
        pointer_stamp(c, art[cell["day"]], pose, delta, s)
        surface.write_to_png(os.path.join(folder, f"frame-{i}.png"))


# X11 can put a popup immediately above the window manager's frame. Observe
# that frame as well as the client inside it: either can move or disappear.
# The same GTK process that owns the sign runs these short-lived drawings.
def pointer_windows(Gdk, GLib, Gtk, dark):
    import cairo
    from Xlib import X, display as xdisplay, error
    gi.require_foreign("cairo")
    link = xdisplay.Display()
    root = link.screen().root
    screen = Gdk.Screen.get_default()
    scale = Gdk.get_default_root_window().get_scale_factor()
    composited = screen.is_composited() and screen.get_rgba_visual() is not None
    live = {}
    paused = False

    slots, tracks = {}, {}

    class Pointer:
        def __init__(self, owner, ref):
            self.owner, self.ref = owner, ref
            self.target = link.create_resource_object("window", int(ref["id"]))
            self.frame = self.target
            while True:
                parent = self.frame.query_tree().parent
                if parent == root:
                    break
                self.frame = parent
            for window in (self.target, self.frame):
                window.change_attributes(event_mask=X.StructureNotifyMask)
            start = root.translate_coords(self.target, 0, 0)
            self.dx, self.dy = ref["screenX"] - start.x, ref["screenY"] - start.y
            self.at = [ref["width"] / 2, ref["height"] / 2]
            self.popup = Gtk.Window(type=Gtk.WindowType.POPUP)
            self.popup.set_title("")
            self.popup.set_accept_focus(False)
            self.popup.set_focus_on_map(False)
            self.popup.set_resizable(False)
            self.popup.set_app_paintable(True)
            # An empty non-resizable GTK toplevel otherwise takes 200 × 200.
            self.popup.set_size_request(104, 104)
            if composited:
                self.popup.set_visual(screen.get_rgba_visual())
            self.popup.realize()
            self.popup.get_window().set_pass_through(True)
            self.popup.connect("draw", self.draw)
            self.layer = link.create_resource_object("window", self.popup.get_window().get_xid())
            self.timer = self.expiry = 0
            self.kind = "rest"
            self.start = 0
            self.images = None
            self.delta = (0, 0)
            self.surface = None
            self.place = None

        def close(self):
            live.pop(self.owner, None)
            for timer in (self.timer, self.expiry):
                if timer:
                    GLib.source_remove(timer)
            self.popup.destroy()
            for item in (self.target, self.frame):
                if not any(item in (p.target, p.frame) for p in live.values()):
                    item.change_attributes(event_mask=0, onerror=lambda *_: True)
            link.flush()

        def expire(self):
            self.expiry = 0
            self.close()
            return False

        def update(self, event):
            kind = event["kind"]
            fresh = self.images is None
            if "day" in event:
                self.images = slots[event["night" if event.get("darkColor") and dark() else "day"]]
            if self.expiry:
                GLib.source_remove(self.expiry)
            self.expiry = GLib.timeout_add_seconds(30, self.expire)
            if kind == "think" and self.timer and self.kind != "done":
                return
            if self.timer:
                GLib.source_remove(self.timer)
                self.timer = 0
            self.animate = Gtk.Settings.get_default().get_property("gtk-enable-animations")
            if fresh and kind == "think" and self.animate:
                kind = "appear"
            self.delta = (0, 0)
            if kind == "move" and self.animate and self.place and self.at != event.get("at"):
                self.departure = self.at
                self.delta = (event["at"][0]-self.at[0], event["at"][1]-self.at[1])
            else:
                self.at = event.get("at", self.at)
                if kind == "move":
                    kind = "rest"
            self.kind, self.start = kind, time.monotonic()
            self.tick(first=True)

        def position(self):
            if paused:
                return
            try:
                if self.target.get_attributes().map_state != X.IsViewable:
                    self.popup.hide()
                    self.place = None
                    return
                origin = root.translate_coords(self.target, 0, 0)
                box = self.target.get_geometry()
                x, y = self.at[0] + self.dx, self.at[1] + self.dy
                if not (0 <= x < box.width and 0 <= y < box.height):
                    self.popup.hide()
                    self.place = None
                    return
                self.clip = (-x/scale, -y/scale, box.width/scale, box.height/scale)
                self.sx = -1 if x + 42*scale > box.width and x >= 42*scale else 1
                self.sy = -1 if y + 42*scale > box.height and y >= 42*scale else 1
                left, top = round((origin.x + x) / scale) - 52, round((origin.y + y) / scale) - 52
                # Only the part over the app can have ink. This is the area
                # to reconstruct from the compositor in a display capture.
                x1, y1 = max(left, origin.x // scale), max(top, origin.y // scale)
                x2, y2 = min(left+104, (origin.x+box.width) // scale), min(top+104, (origin.y+box.height) // scale)
                self.place = [x1, y1, x2-x1, y2-y1]
                self.popup.move(left, top)
                self.popup.show()
                self.popup.get_window().input_shape_combine_region(cairo.Region(), 0, 0)
                Gdk.Display.get_default().sync()
                self.layer.configure(sibling=self.frame, stack_mode=X.Above)
                link.flush()
                self.render()
            except error.XError:
                self.close()

        def draw(self, _, c):
            c.set_operator(cairo.OPERATOR_SOURCE)
            if self.surface:
                c.set_source_surface(self.surface)
                c.paint()
            return True

        def tick(self, first=False):
            self.timer = 0
            if self.owner not in live:
                return False
            ms = int(1000*(time.monotonic()-self.start))
            self.pose, change = pointer_sample(tracks, self.kind, ms, not self.animate, self.delta)
            if self.kind == "move":
                dx, dy = pointer_offset(self.pose, self.delta)
                x, y = self.departure
                self.at = [max(0, min(self.ref["width"]-1, x+dx)), max(0, min(self.ref["height"]-1, y+dy))]
            if change is None and self.kind == "done":
                self.close()
                return False
            if first or self.kind == "move":
                self.position()
            elif self.place and not paused:
                self.render()
            if self.owner not in live:
                return False
            if change is not None:
                self.timer = GLib.timeout_add(max(16, change-ms) if self.place else 1500, self.tick)
            elif self.animate and self.kind in ("appear", "click", "double", "move", "drop"):
                self.kind, self.start = "think", time.monotonic()
                self.timer = GLib.timeout_add(16 if self.place else 1400, self.tick)
            elif self.kind not in ("wait", "drag"):
                self.kind = "rest"
            return False

        def render(self):
            self.surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, 104*scale, 104*scale)
            self.surface.set_device_scale(scale, scale)
            c = cairo.Context(self.surface)
            c.translate(52, 52)
            c.rectangle(*self.clip)
            c.clip()
            c.scale(self.sx, self.sy)
            pointer_stamp(c, self.images, self.pose, self.delta, scale)
            if not composited:
                pointer_shape(self.surface)
                self.popup.get_window().shape_combine_region(Gdk.cairo_region_create_from_surface(self.surface), 0, 0)
            self.popup.queue_draw()

    def changed(*_):
        dirty = set()
        while link.pending_events():
            event = link.next_event()
            if event.type in (X.ConfigureNotify, X.MapNotify, X.UnmapNotify, X.DestroyNotify):
                dirty.add(event.window.id)
        for p in list(live.values()):
            if p.target.id in dirty or p.frame.id in dirty:
                p.position()
        return True

    GLib.io_add_watch(link.fileno(), GLib.IO_IN, changed)

    def update(event):
        nonlocal paused
        kind = event["kind"]
        if kind in ("pause", "resume"):
            paused = kind == "pause"
            for p in list(live.values()):
                if not paused:
                    p.position()
                elif not composited:
                    p.popup.hide()
        else:
            if "motion" in event:
                tracks.update(event["motion"])
            for index, encoded in event.get("install", {}).items():
                slots[int(index)] = pointer_plates(encoded)
            owner, ref = event["id"], event.get("window")
            p = live.get(owner)
            if kind == "move" and p and p.ref["id"] != ref["id"]:
                return {item.owner: [item.layer.id, item.place] for item in live.values()}
            if p and (kind == "hide" or (ref and p.ref["id"] != ref["id"])):
                p.close()
                p = None
            if not p and ref and str(ref["id"]).isdigit() and event.get("day") in slots:
                live[owner] = p = Pointer(owner, ref)
            if p:
                p.update(event)
        Gdk.Display.get_default().sync()
        return {p.owner: [p.layer.id, p.place if composited or not paused else None] for p in live.values()}

    return update


def pill_process():
    gi.require_version("Gtk", "3.0")
    gi.require_version("GdkX11", "3.0")
    from gi.repository import Gdk, GdkX11, GLib, Gtk, Pango
    if not Gtk.init_check([])[0]:
        return
    x11 = ctypes.CDLL(ctypes.util.find_library("X11"))
    shape = ctypes.CDLL(ctypes.util.find_library("Xext"))
    x11.XOpenDisplay.restype = ctypes.c_void_p

    class XRectangle(ctypes.Structure):
        _fields_ = [("x", ctypes.c_short), ("y", ctypes.c_short), ("width", ctypes.c_ushort), ("height", ctypes.c_ushort)]
    shape.XShapeCombineRectangles.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.POINTER(XRectangle), ctypes.c_int, ctypes.c_int, ctypes.c_int]
    x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
    link = ctypes.c_void_p(x11.XOpenDisplay(None))

    screen = Gdk.Screen.get_default()
    window = Gtk.Window(type=Gtk.WindowType.POPUP)
    window.set_title("OpenSky")
    window.set_accept_focus(False)
    window.set_type_hint(Gdk.WindowTypeHint.NOTIFICATION)
    window.set_resizable(False)
    see_through = screen.is_composited() and screen.get_rgba_visual() is not None
    if see_through:
        window.set_visual(screen.get_rgba_visual())
    around = 24 if see_through else 0
    row = Gtk.Box(name="pill")
    name = Gtk.Label(name="who")
    name.set_ellipsize(Pango.EllipsizeMode.END)
    rest = Gtk.Label(label=" using your computer")
    stop = Gtk.EventBox(name="stop")
    stop.set_visible_window(True)
    stop.set_margin_start(14)
    inside = Gtk.Box(spacing=7)
    inside.set_margin_start(12)
    inside.set_margin_end(12)
    square = Gtk.Box(name="square")
    square.set_size_request(10, 10)
    square.set_valign(Gtk.Align.CENTER)
    inside.pack_start(square, False, False, 0)
    inside.pack_start(Gtk.Label(label="Stop"), False, False, 0)
    stop.add(inside)
    for part in (name, rest, stop):
        row.pack_start(part, False, False, 0)
    window.add(row)
    style = Gtk.CssProvider()
    Gtk.StyleContext.add_provider_for_screen(screen, style, Gtk.STYLE_PROVIDER_PRIORITY_USER)
    state = {"who": {}, "card": None, "points": [], "shown": False, "away": False, "timer": 0, "down": False, "stop": [0, 0, 0, 0]}

    def dark():
        settings = Gtk.Settings.get_default()
        return settings.get_property("gtk-application-prefer-dark-theme") or settings.get_property("gtk-theme-name").lower().endswith("-dark")

    def look():
        who = state["who"]
        ground, ink, light = pill_colors((dark() and who.get("darkColor")) or who.get("color") or "#1767D2")
        over = "255,255,255" if light < 0.03 else "0,0,0"
        rgb = lambda color: ",".join(str(value) for value in color)
        style.load_from_data(f"""
          window {{ background: transparent; }}
          #pill {{ margin: {around}px; min-height: 28px; padding: 4px 4px 4px 16px; border-radius: {18 if see_through else 0}px; background: rgb({rgb(ground)});
                  box-shadow: {"0 4px 14px rgba(0,0,0,0.3)" if see_through else "none"}; }}
          #pill label {{ color: rgb({rgb(ink)}); font-size: 13px; font-weight: 500; }}
          #stop {{ min-height: 28px; border-radius: 14px; background: rgba({over},0.18); }}
          #stop.over {{ background: rgba({over},0.34); }}
          #square {{ background: rgb({rgb(ink)}); border-radius: 2.5px; }}
        """.encode())
        name.set_text(who.get("name") or "OpenSky")
        name.set_max_width_chars(28)

    def display_area():
        shown = Gdk.Display.get_default()
        scale = Gdk.get_default_root_window().get_scale_factor()
        monitors = [shown.get_monitor(index) for index in range(shown.get_n_monitors())]
        wanted = state["who"].get("display")
        monitor = next((one for one in monitors if GdkX11.X11Monitor.get_output(one) == wanted), None) or shown.get_primary_monitor() or monitors[0]
        whole, free = monitor.get_geometry(), monitor.get_workarea()
        front = screen.get_active_window()
        full = front is not None and which("xprop") is not None and "_NET_WM_STATE_FULLSCREEN" in subprocess.run(
            ["xprop", "-id", str(front.get_xid()), "_NET_WM_STATE"], capture_output=True, text=True).stdout
        return (whole.x, whole.y, whole.width, whole.height), max(free.y - whole.y, 0) + (60 if full else 8), scale

    def put():
        size = window.get_preferred_size()[1]
        width, height = size.width - 2 * around, size.height - 2 * around
        area, top, scale = display_area()
        card = state["card"] and [state["card"][key] / scale for key in ("x", "y", "width", "height")]
        place = pill_place(area, width, height, top, card, [(px / scale, py / scale) for px, py in state["points"]])
        state["away"] = place is None
        if place is None:
            window.hide()
            Gdk.Display.get_default().sync()
            return
        x, y = place
        window.show_all()
        window.resize(size.width, size.height)
        window.move(int(x) - around, int(y) - around)
        window.get_window().raise_()
        # Only Stop takes the pointer.
        place = stop.get_allocation()
        part = XRectangle(place.x * scale, place.y * scale, place.width * scale, place.height * scale)
        Gdk.Display.get_default().sync()
        shape.XShapeCombineRectangles(link, window.get_window().get_xid(), 2, 0, 0, ctypes.byref(part), 1, 0, 0)
        if not see_through:
            # No compositor: the round ends are cut out of the window itself, a row at a time.
            wide, high = size.width * scale, size.height * scale
            rows = (XRectangle * high)()
            for line in range(high):
                off = abs(line + 0.5 - high / 2)
                cut = round(high / 2 - max((high / 2) ** 2 - off ** 2, 0) ** 0.5)
                rows[line] = XRectangle(cut, line, wide - 2 * cut, 1)
            shape.XShapeCombineRectangles(link, window.get_window().get_xid(), 0, 0, 0, rows, high, 0, 0)
        x11.XSync(link, 0)
        state["stop"] = [place.x * scale, place.y * scale, place.width * scale, place.height * scale]

    def say(text):
        print(text, flush=True)

    def away(pressed=False):
        state.update(shown=False, points=[], down=False)
        stop.get_style_context().remove_class("over")
        window.hide()
        Gdk.Display.get_default().sync()
        if state["timer"]:
            GLib.source_remove(state["timer"])
            state["timer"] = 0
        if pressed:
            say(f"pressed {state['who'].get('owner') or 0}")

    def over():
        state["timer"] = 0
        away()
        return False

    def pressing(_, event):
        state["down"] = event.button == 1

    def released(widget, event):
        place, inside_it = widget.get_allocation(), state["down"]
        state["down"] = False
        if inside_it and 0 <= event.x < place.width and 0 <= event.y < place.height:
            away(pressed=True)

    stop.add_events(Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.BUTTON_RELEASE_MASK | Gdk.EventMask.ENTER_NOTIFY_MASK | Gdk.EventMask.LEAVE_NOTIFY_MASK)
    stop.connect("button-press-event", pressing)
    stop.connect("button-release-event", released)
    stop.connect("enter-notify-event", lambda *_: stop.get_style_context().add_class("over"))
    stop.connect("leave-notify-event", lambda *_: stop.get_style_context().remove_class("over"))

    pointers = None

    def told(line):
        nonlocal pointers
        message = json.loads(line)
        if "pointer" in message:
            try:
                if pointers is None:
                    pointers = pointer_windows(Gdk, GLib, Gtk, dark)
                return say(json.dumps(pointers(message["pointer"])))
            except Exception:
                return say("{}")
        if "show" in message:
            state["who"], state["card"] = message["show"], message["show"].get("card")
            look()
            window.show_all()
            state["shown"] = True
            if state["timer"]:
                GLib.source_remove(state["timer"])
            state["timer"] = GLib.timeout_add(int(min(message["show"]["seconds"] * 1000, 2 ** 31 - 1)), over)
            # The sizes are known once GTK has laid it out.
            while Gtk.events_pending():
                Gtk.main_iteration()
            put()
            return say(json.dumps({"windows": [window.get_window().get_xid()], "stop": state["stop"]}))
        if message.get("hide"):
            away()
        if "card" in message:
            state["card"] = message["card"]
        if "clear" in message:
            state["points"] = message["clear"]
        if state["shown"]:
            put()
        say("away" if state["shown"] and state["away"] else "done")
        return None

    def read():
        for line in sys.stdin:
            GLib.idle_add(lambda text=line: told(text) and False)
        GLib.idle_add(Gtk.main_quit)

    window.realize()
    threading.Thread(target=read, daemon=True).start()
    say("ready")
    Gtk.main()


def screen_displays():
    Gdk, GdkX11 = gdk()
    shown = Gdk.Display.get_default()
    # xdotool and the root pixbuf use device pixels. GDK geometry uses application pixels.
    scale = Gdk.get_default_root_window().get_scale_factor()
    with windows() as x:
        desktop = (x.read(x.root, "_NET_CURRENT_DESKTOP") or [0])[0]
        free = x.read(x.root, "_NET_WORKAREA")[4 * desktop:4 * desktop + 4]
    displays = []
    for index in range(shown.get_n_monitors()):
        monitor = shown.get_monitor(index)
        place = monitor.get_geometry()
        displays.append({"id": GdkX11.X11Monitor.get_output(monitor), "x": place.x * scale, "y": place.y * scale,
                         "width": place.width * scale, "height": place.height * scale, "main": monitor.is_primary() or shown.get_n_monitors() == 1})
        # Without panels: one area for all displays together.
        whole, left, top = displays[-1], max(place.x * scale, free[0]) if free else 0, max(place.y * scale, free[1]) if free else 0
        if free and free[2] > 0:
            right, bottom = min(whole["x"] + whole["width"], free[0] + free[2]), min(whole["y"] + whole["height"], free[1] + free[3])
            if right > left and bottom > top:
                whole["work"] = {"x": left, "y": top, "width": right - left, "height": bottom - top}
    return displays


def check_display(place):
    if not any(all(place[key] == d[key] for key in ("id", "x", "y", "width", "height")) for d in screen_displays()):
        fail("display_changed", "Display changed. Look at the screen again.")


def screen_info():
    need_pointer()
    displays = screen_displays()
    window = active_window()
    app = app_for_window(window)
    front = None
    if app:
        front = public_app(app)
        place = dict(line.split("=", 1) for line in run(["xdotool", "getwindowgeometry", "--shell", window], check=False).stdout.splitlines() if "=" in line)
        if "WIDTH" in place:
            front["window"] = {"x": int(place["X"]), "y": int(place["Y"]), "width": int(place["WIDTH"]), "height": int(place["HEIGHT"])}
    return {"displays": displays, "front": front}


def app_at(x, y):
    need_pointer()
    Gdk, _ = gdk()
    scale = Gdk.get_default_root_window().get_scale_factor()
    x, y = x / scale, y / scale
    for window in reversed(Gdk.Screen.get_default().get_window_stack() or []):
        place = window.get_frame_extents()
        if place.x <= x < place.x + place.width and place.y <= y < place.y + place.height and window.is_viewable():
            return app_for_window(str(window.get_xid()))
    return None


# ---- foreground mode on one window (src/screen-window.mjs)


class XAttributes(ctypes.Structure):
    _fields_ = ([(name, ctypes.c_int) for name in ("x", "y", "width", "height", "border", "depth")] + [("visual", ctypes.c_void_p), ("root", ctypes.c_ulong)]
                + [(name, ctypes.c_int) for name in ("kind", "bits", "gravity", "store")] + [("planes", ctypes.c_ulong), ("pixel", ctypes.c_ulong), ("under", ctypes.c_int), ("colormap", ctypes.c_ulong)]
                + [(name, ctypes.c_int) for name in ("installed", "shown")] + [(name, ctypes.c_long) for name in ("all_events", "own_events", "kept_events")]
                + [("override", ctypes.c_int), ("screen", ctypes.c_void_p)])


class Windows:
    """The windows of the screen as the X server and the window manager have them, override-redirect menus among them. A window can go at any time; what is
    asked about one that did is empty."""

    def __init__(self):
        need_pointer()
        self.x11 = x11 = ctypes.CDLL(ctypes.util.find_library("X11"))
        many, one = ctypes.POINTER(ctypes.c_ulong), ctypes.c_ulong
        for name, result, arguments in (
            ("XOpenDisplay", ctypes.c_void_p, [ctypes.c_char_p]), ("XDefaultRootWindow", one, [ctypes.c_void_p]), ("XFree", ctypes.c_int, [ctypes.c_void_p]),
            ("XQueryTree", ctypes.c_int, [ctypes.c_void_p, one, many, many, ctypes.POINTER(many), ctypes.POINTER(ctypes.c_uint)]),
            ("XGetWindowAttributes", ctypes.c_int, [ctypes.c_void_p, one, ctypes.POINTER(XAttributes)]),
            ("XTranslateCoordinates", ctypes.c_int, [ctypes.c_void_p, one, one, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), many]),
            ("XInternAtom", one, [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]), ("XSync", ctypes.c_int, [ctypes.c_void_p, ctypes.c_int]),
            ("XGetWindowProperty", ctypes.c_int, [ctypes.c_void_p, one, one, ctypes.c_long, ctypes.c_long, ctypes.c_int, one, many, ctypes.POINTER(ctypes.c_int), many, many, ctypes.POINTER(ctypes.c_void_p)]),
            ("XSetErrorHandler", ctypes.c_void_p, [ctypes.c_void_p]),
        ):
            call = getattr(x11, name)
            call.restype, call.argtypes = result, arguments
        self.quiet = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)(lambda *_: 0)
        self.link = x11.XOpenDisplay(None)
        if not self.link:
            fail("no_display", "Pictures and pointing need an X11 session; this one has none.")
        self.root = x11.XDefaultRootWindow(self.link)
        self.atoms = {}
        try:
            self.shape = ctypes.CDLL(ctypes.util.find_library("Xext"))
            self.shape.XShapeGetRectangles.restype = ctypes.c_void_p
            self.shape.XShapeGetRectangles.argtypes = [ctypes.c_void_p, one, ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
        except Exception:
            self.shape = None

    def __enter__(self):
        # An error of Xlib's ends the program where nobody takes it, and GTK takes only its own.
        self.before = self.x11.XSetErrorHandler(ctypes.cast(self.quiet, ctypes.c_void_p))
        return self

    def __exit__(self, *_):
        self.x11.XSync(self.link, 0)
        self.x11.XSetErrorHandler(self.before)

    def children(self, window):
        found, count, none, parent = ctypes.POINTER(ctypes.c_ulong)(), ctypes.c_uint(), ctypes.c_ulong(), ctypes.c_ulong()
        if not self.x11.XQueryTree(self.link, window, ctypes.byref(none), ctypes.byref(parent), ctypes.byref(found), ctypes.byref(count)) or not found:
            return []
        numbers = [found[index] for index in range(count.value)]
        self.x11.XFree(found)
        return numbers

    def atom(self, name):
        if name not in self.atoms:
            self.atoms[name] = self.x11.XInternAtom(self.link, name.encode(), 0)
        return self.atoms[name]

    def read(self, window, name):
        """A property: its numbers, or its bytes where it is text. Empty where there is none."""
        kind, form, count, left, data = ctypes.c_ulong(), ctypes.c_int(), ctypes.c_ulong(), ctypes.c_ulong(), ctypes.c_void_p()
        if self.x11.XGetWindowProperty(self.link, window, self.atom(name), 0, 4096, 0, 0, ctypes.byref(kind), ctypes.byref(form), ctypes.byref(count), ctypes.byref(left), ctypes.byref(data)) or not data:
            return []
        value = ctypes.string_at(data, count.value) if form.value == 8 else list(ctypes.cast(data, ctypes.POINTER(ctypes.c_ulong))[:count.value]) if form.value == 32 else []
        self.x11.XFree(data)
        return value

    def frame(self, window):
        """Its place on the screen, whether it is shown there, and whether the window manager leaves it alone (menus)."""
        about = XAttributes()
        if not self.x11.XGetWindowAttributes(self.link, window, ctypes.byref(about)):
            return None
        x, y, none = ctypes.c_int(), ctypes.c_int(), ctypes.c_ulong()
        self.x11.XTranslateCoordinates(self.link, window, self.root, 0, 0, ctypes.byref(x), ctypes.byref(y), ctypes.byref(none))
        size = {"x": x.value, "y": y.value, "width": about.width, "height": about.height}
        # Viewable, and with something to show.
        return size, about.shown == 2 and about.kind == 1, bool(about.override)

    def takes_presses(self, window):
        if not self.shape:
            return True
        count, order = ctypes.c_int(), ctypes.c_int()
        found = self.shape.XShapeGetRectangles(self.link, window, 2, ctypes.byref(count), ctypes.byref(order))
        if found:
            self.x11.XFree(found)
        return count.value > 0

    def client(self, top, depth=0):
        """The program's own window in a window manager's frame."""
        if self.read(top, "WM_STATE"):
            return top
        for child in self.children(top) if depth < 3 else []:
            found = self.client(child, depth + 1)
            if found:
                return found
        return None

    def names(self, window, name):
        return {atom for atom in self.read(window, name)}

    def about(self, client, top=None):
        pid = self.read(client, "_NET_WM_PID") or next((found for leader in self.read(client, "WM_CLIENT_LEADER")[:1] for found in [self.read(leader, "_NET_WM_PID")]), [])
        states, kinds = self.names(client, "_NET_WM_STATE"), self.names(client, "_NET_WM_WINDOW_TYPE")
        placed = self.frame(client)
        override = bool(placed and placed[2])
        has = lambda where, *names: any(self.atom(name) in where for name in names)
        desktop, current = self.read(client, "_NET_WM_DESKTOP"), self.read(self.root, "_NET_CURRENT_DESKTOP")
        hints = self.read(client, "WM_NORMAL_HINTS")
        title = self.read(client, "_NET_WM_NAME") or self.read(client, "WM_NAME")
        away = bool(desktop and current and desktop[0] not in (current[0], 0xFFFFFFFF, 0xFFFFFFFFFFFFFFFF))
        return {
            "id": client, "top": top or client, "pid": pid[0] if pid else None, "box": placed[0] if placed else None, "shown": bool(placed and placed[1]),
            "title": title.decode("utf-8", "replace") if isinstance(title, bytes) else "",
            "minimized": (self.read(client, "WM_STATE") or [1])[0] == 3 and not away, "away": away,
            "stays": override or has(states, "_NET_WM_STATE_ABOVE") or has(kinds, "_NET_WM_WINDOW_TYPE_DOCK"),
            "below": has(kinds, "_NET_WM_WINDOW_TYPE_DESKTOP"), "full": has(states, "_NET_WM_STATE_FULLSCREEN"),
            "held": has(states, "_NET_WM_STATE_FULLSCREEN", "_NET_WM_STATE_MAXIMIZED_VERT", "_NET_WM_STATE_MAXIMIZED_HORZ"),
            # Its least and its greatest size are one: it keeps its size.
            "fixed": len(hints) > 8 and hints[0] & 48 == 48 and hints[5:7] == hints[7:9],
            "belongs": override or bool(self.read(client, "WM_TRANSIENT_FOR")) or has(kinds, *("_NET_WM_WINDOW_TYPE_" + name for name in ("DIALOG", "MENU", "POPUP_MENU", "DROPDOWN_MENU", "TOOLTIP", "UTILITY", "COMBO", "SPLASH"))),
        }

    def stack(self):
        """What is shown, the front one first."""
        found = []
        for top in reversed(self.children(self.root)):
            placed = self.frame(top)
            if not placed or not placed[1] or placed[0]["width"] < 4 or placed[0]["height"] < 4:
                continue
            found.append({**self.about(self.client(top) or top, top), "outer": placed[0]})
        return found


_windows = []


def windows():
    if not _windows:
        _windows.append(Windows())
    return _windows[0]


def lies_over(a, b):
    return a["x"] < b["x"] + b["width"] and b["x"] < a["x"] + a["width"] and a["y"] < b["y"] + b["height"] and b["y"] < a["y"] + a["height"]


def named_windows(x, pid, stack):
    """The windows of an app somebody would name, also those that aren't shown now, the front one first."""
    listed = x.read(x.root, "_NET_CLIENT_LIST_STACKING") or x.read(x.root, "_NET_CLIENT_LIST")
    all_of_them = [x.about(client) for client in reversed(listed)] if listed else [one for one in stack if not one["below"]]
    own = [one for one in all_of_them if one["pid"] == pid]
    return [one for one in own if not one["belongs"]] or own


def surroundings(x, number, pid, stack=None):
    """The window, what of its app belongs to it, and what else lies over it; None where it isn't on the screen."""
    stack = stack or x.stack()
    at = next((index for index, one in enumerate(stack) if one["id"] == number and one["pid"] == pid), None)
    if at is None:
        return None
    signs = {pill.window, *(place for place, _ in pill.pointers.values())}
    over = [one for one in stack[:at] if one["top"] not in signs]
    parts = [one for one in over if one["pid"] == pid and one["belongs"]]
    return stack[at], parts, [one for one in over if one not in parts], [one for one in stack[:at] if one["top"] == pill.window]


def screen_window(message):
    app = next((one for one in running_apps() if one["pid"] == message["pid"]), None) if message.get("pid") else find_running(message.get("query"))
    if not app or not app.get("pid"):
        return {"app": None, "windows": [], "now": None}
    with windows() as x:
        number, pid = message.get("window"), app["pid"]
        if message.get("front"):
            forward(x, app, number)
        stack = x.stack()
        named = named_windows(x, pid, stack)
        active = active_window()
        state = lambda one: "minimized" if one["minimized"] else "elsewhere" if one["away"] or not one["shown"] else "open"
        said = {"app": public_app(app), "now": None, "windows": [{"id": one["id"], "title": one["title"], "state": state(one), "main": str(one["id"]) == active} for one in named]}
        around = surroundings(x, number, pid, stack) if number else None
        if not around:
            return said
        at, parts, above, signs = around
        whole = {"x": 0, "y": 0, **{key: value for key, value in x.frame(x.root)[0].items() if key in ("width", "height")}}
        covers = []
        for one in above:
            box = one["outer"]
            # Something clear over everything, as some helpers keep it, lets presses through.
            if box["width"] >= whole["width"] and box["height"] >= whole["height"] and one["stays"] and not x.takes_presses(one["top"]):
                continue
            owner = app_for_window(str(one["id"])) or {"id": "", "displayName": one["title"] or "another window"}
            covers.append({"id": one["id"], "app": public_app(owner), **box, "stays": one["stays"], "sign": False, "prompt": False})
        covers += [{"id": one["id"], "app": None, **one["outer"], "stays": True, "sign": True, "prompt": False} for one in signs]
        said["now"] = {"id": number, "title": at["title"], **at["box"], "front": active == str(number) or any(active == str(one["id"]) for one in parts), "fullScreen": at["full"],
                       "movable": not at["held"], "resizable": not at["held"] and not at["fixed"], "parts": [{"id": one["id"], **one["box"]} for one in parts], "above": covers}
        return said


def forward(x, app, number):
    leave_to_person()
    if active_window() != str(number):
        run(["xdotool", "windowactivate", "--sync", str(number)], check=False, timeout=5)
    # (One that has the keys may still lie under a window that takes none.)
    run(["xdotool", "windowraise", str(number)], check=False)
    # (Told of the front, a window manager may still be raising it.)
    until(lambda: active_window() == str(number), 1)
    if active_window() != str(number):
        fail("not_in_front", f"{app.get('displayName')} did not come to the front. Nothing was done.")
    gave_way["person"] = None
    until(lambda: x.frame(number) and x.frame(number)[1], 1)


def screen_window_place(message):
    if not message.get("back"):
        leave_to_person()
    number, wanted = message["window"], {key: int(message[key]) for key in ("x", "y", "width", "height")}
    with windows() as x:
        def now():
            last, same = None, 0
            for _ in range(30):
                placed = x.frame(number)
                if not placed:
                    fail("window_changed", "The window changed or closed. Look again before acting.")
                same = same + 1 if placed[0] == last else 0
                last = placed[0]
                if same >= 3:
                    break
                time.sleep(0.02)
            return last
        before = now()
        if (before["width"], before["height"]) != (wanted["width"], wanted["height"]):
            run(["xdotool", "windowsize", str(number), str(wanted["width"]), str(wanted["height"])], check=False)
            now()
        # Whether a place is the frame's or the window's own differs between window managers: what it missed by is taken off the second time.
        at = dict(wanted)
        for _ in range(3):
            run(["xdotool", "windowmove", str(number), str(at["x"]), str(at["y"])], check=False)
            placed = now()
            if placed["x"] == wanted["x"] and placed["y"] == wanted["y"]:
                break
            at = {key: at[key] + wanted[key] - placed[key] for key in ("x", "y")}
        return placed


def window_hit(x, place, number, pid):
    """Whose window takes a press at this place, and whether it is this one or something of it."""
    around = surroundings(x, number, pid)
    if not around:
        return None, False
    at, parts, above, _ = around
    within = lambda one: one["x"] <= place[0] < one["x"] + one["width"] and one["y"] <= place[1] < one["y"] + one["height"]
    for one in order_of(x, [*parts, *above]):
        if within(one["outer"]) and x.takes_presses(one["top"]):
            return app_for_window(str(one["id"])) or {"id": "", "displayName": one["title"] or "another window"}, one in parts
    return (app_for_window(str(number)), True) if within(at["box"]) else (None, False)


def order_of(x, some):
    order = {top: index for index, top in enumerate(reversed(x.children(x.root)))}
    return sorted(some, key=lambda one: order.get(one["top"], len(order)))


def aim_in_window(message, on_keys):
    """The message with its places where the window is now, once nothing else takes a press there and the window has the keys for typing."""
    window = message.get("inWindow")
    if not window:
        return message
    with windows() as x:
        around = surroundings(x, window["id"], window["pid"])
        if not around or any(around[0]["box"][key] != window[key] for key in ("width", "height")):
            fail("window_changed", "The window changed or closed. Look again before acting.")
        at, parts, _, _ = around
        if on_keys:
            active = active_window()
            if active != str(window["id"]) and not any(active == str(one["id"]) for one in parts):
                fail("front_changed", "Another window is in front now. Nothing was done. Attach the window again to bring it to the front.")
            return message
        aimed, places = dict(message), []
        for across, down in (("x", "y"), ("toX", "toY")):
            if aimed.get(across) is not None:
                aimed[across] += at["box"]["x"] - window["x"]
                aimed[down] += at["box"]["y"] - window["y"]
                places.append((aimed[across], aimed[down]))
        pill.stand_clear(*places)
        for place in places:
            there, part = window_hit(x, place, window["id"], window["pid"])
            if not part:
                fail("front_changed", f"{there['displayName'] if there else 'Something else'} covers that place now. Nothing was done. Look again.")
        return aimed


def window_picture(message):
    """The window by itself, whatever covers it, and with it the menus and dialogs of its app that are named beside it."""
    Gdk, GdkX11 = gdk()
    from gi.repository import GdkPixbuf
    place, numbers, expected = message["display"], message["windows"], message["window"]
    area = place["area"]
    left, top, width, height = place["x"] + area["x"], place["y"] + area["y"], area["width"], area["height"]
    for number in numbers:
        keep_contents(str(number))
    with windows() as x:
        frames = lambda: [placed[0] if placed and placed[1] else None for placed in map(x.frame, numbers)]
        def unchanged(them):
            return all(them) and all(them[0][key] == expected[key] for key in (("x", "y", "width", "height") if len(numbers) > 1 else ("width", "height")))
        before = frames()
        if not unchanged(before):
            return {"changed": True}
        if len(numbers) == 1:
            left, top = before[0]["x"], before[0]["y"]
        scale = Gdk.get_default_root_window().get_scale_factor()
        whole = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, False, 8, width, height)
        whole.fill(0x000000FF)
        # The front one is painted last.
        order = [one["id"] for one in order_of(x, [{"id": number, "top": next((top for top in x.children(x.root) if top == number or x.client(top) == number), number)} for number in numbers])]
        for number in reversed(order):
            box = before[numbers.index(number)]
            source = GdkX11.X11Window.foreign_new_for_display(Gdk.Display.get_default(), number)
            part = source and Gdk.pixbuf_get_from_window(source, 0, 0, -(-box["width"] // scale), -(-box["height"] // scale))
            if not part:
                return {"changed": True}
            x0, y0 = max(box["x"], left), max(box["y"], top)
            wide, high = min(box["x"] + box["width"], left + width) - x0, min(box["y"] + box["height"], top + height) - y0
            if wide > 0 and high > 0:
                part.composite(whole, x0 - left, y0 - top, wide, high, box["x"] - left, box["y"] - top, 1, 1, GdkPixbuf.InterpType.NEAREST, 255)
        after = frames()
        if after != before and not (len(numbers) == 1 and unchanged(after)):
            return {"changed": True}
    whole.savev(message["path"], "png", [], [])
    return {"path": message["path"], "width": width, "height": height, "fileWritten": True, "area": True}


def screen_input(message):
    kind = message.get("kind")
    need_pointer()
    leave_to_person()
    message = aim_in_window(message, kind in ("typeText", "pressKey"))
    x, y = message.get("x") or 0, message.get("y") or 0
    if message.get("inWindow"):
        pass
    elif kind == "drag":
        pill.stand_clear((x, y), (message["toX"], message["toY"]))
    elif kind not in ("typeText", "pressKey"):
        pill.stand_clear((x, y))
    if message.get("display"):
        check_display(message["display"])
    there = app_for_window(active_window()) if kind in ("typeText", "pressKey") else app_for_window(str(message["inWindow"]["id"])) if message.get("inWindow") else app_at(x, y)
    if message.get("expect") and (there is None or there["id"] != message["expect"]):
        fail("front_changed", "Another app is there now. Nothing was done; look at the screen again.")
    if message.get("windowRef"):
        window = active_window()
        front = app_for_window(window)
        if not front or window != message["windowRef"]["id"]:
            fail("window_changed", "The window changed or closed. Look again before acting.")
        aim_at_window(front, message)
    if there and there.get("atspi") is not None and (kind == "typeText" or (kind == "pressKey" and writes_text(message.get("combo")))):
        for node, _, _ in walk_tree(there):
            if is_secure(node) and "focused" in state_names(node):
                refuse_secure(node)
    if kind == "move":
        send("mousemove", "--sync", int(x), int(y))
    elif kind == "click":
        click_real(x, y, message.get("button") or "left", message.get("count") or 1, message.get("combo"), message.get("duration"))
    elif kind == "drag":
        drag_real(x, y, message["toX"], message["toY"])
    elif kind == "scroll":
        wheel_real(x, y, message.get("direction"), message.get("pages"))
    elif kind == "typeText":
        type_real(message.get("text") or "")
    elif kind == "pressKey" and message.get("paste"):
        readable = there is not None and there.get("atspi") is not None
        seeing_paste(next((node for node, _, _ in walk_tree(there) if "focused" in state_names(node) and is_text_field(node)), None) if readable else None,
                     lambda: press_real(message.get("combo"), message.get("duration")))
        return {"ok": True, "how": "foreground", "taken": made["taken"]}
    elif kind == "pressKey":
        press_real(message.get("combo"), message.get("duration"))
    else:
        fail("unknown_command", f"Unknown screen input {kind}")
    return {"ok": True, "how": "foreground"}


def below_sign(image, left, top, seen):
    """The pill's place in a picture of the screen, filled with what lies under it: a compositor keeps every window whole, also where another covers it. Only what
    windows really show there is put in. Where that leaves anything open (no compositor, the desktop's bare ground, a window that is seen through), the picture
    stays as it is, and the pill's place is returned, in GDK's units on the screen."""
    if seen is None:
        return None
    Gdk, GdkX11 = gdk()
    from gi.repository import GdkPixbuf
    x, y = max(seen[0], left), max(seen[1], top)
    root = Gdk.get_default_root_window()
    scale = root.get_scale_factor()
    wide = min(seen[0] + seen[2], left + image.get_width() // scale) - x
    high = min(seen[1] + seen[3], top + image.get_height() // scale) - y
    if wide <= 0 or high <= 0:
        return None
    if not Gdk.Screen.get_default().is_composited():
        return x, y, wide, high
    x11 = ctypes.CDLL(ctypes.util.find_library("X11"))
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong] + [ctypes.POINTER(ctypes.c_ulong)] * 2 + [ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)), ctypes.POINTER(ctypes.c_uint)]
    x11.XFree.argtypes = [ctypes.c_void_p]
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    link = x11.XOpenDisplay(None)
    children, count, none, parent = ctypes.POINTER(ctypes.c_ulong)(), ctypes.c_uint(), ctypes.c_ulong(), ctypes.c_ulong()
    x11.XQueryTree(link, root.get_xid(), ctypes.byref(none), ctypes.byref(parent), ctypes.byref(children), ctypes.byref(count))
    # The windows with their frames, menus among them, the lowest first.
    stack = [children[index] for index in range(count.value)]
    x11.XFree(children)
    x11.XCloseDisplay(link)
    under = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, True, 8, wide * scale, high * scale)
    under.fill(0)
    excluded = {pill.window, *(number for number, _ in pill.pointers.values())}
    for xid in stack:
        if xid in excluded:
            continue
        window = GdkX11.X11Window.foreign_new_for_display(Gdk.Display.get_default(), xid)
        if window is None or not window.is_viewable():
            continue
        _, wx, wy = window.get_origin()
        sx, sy = max(wx, x), max(wy, y)
        sw, sh = min(wx + window.get_width(), x + wide) - sx, min(wy + window.get_height(), y + high) - sy
        if sw <= 0 or sh <= 0:
            continue
        part = Gdk.pixbuf_get_from_window(window, sx - wx, sy - wy, sw, sh)
        if part is None:
            continue
        part.composite(under, (sx - x) * scale, (sy - y) * scale, sw * scale, sh * scale, (sx - x) * scale, (sy - y) * scale, 1, 1, GdkPixbuf.InterpType.NEAREST, 255)
    if not opaque(under.get_pixels(), under.get_width(), under.get_height(), under.get_rowstride()):
        return x, y, wide, high
    at_x, at_y = (x - left) * scale, (y - top) * scale
    under.composite(image, at_x, at_y, wide * scale, high * scale, at_x, at_y, 1, 1, GdkPixbuf.InterpType.NEAREST, 255)
    return None


def opaque(pixels, width, height, stride):
    """Whether every point of a picture with an alpha channel is there whole."""
    return all(min(pixels[row * stride + 3:row * stride + 4 * width:4]) == 255 for row in range(height))


def screen_picture(message):
    if message.get("windows"):
        check_display(message["display"])
        return window_picture(message)
    # Freeze placement before reading the stack. Without a compositor the
    # windows are unmapped and XSync'ed before getting the root pixels.
    pill.pointer({"kind": "pause"})
    try:
        return display_picture(message)
    finally:
        pill.pointer({"kind": "resume"})


def display_picture(message):
    Gdk, _ = gdk()
    place = message["display"]
    check_display(place)
    area = place.get("area", {})
    x, y = place["x"] + area.get("x", 0), place["y"] + area.get("y", 0)
    width, height = area.get("width", place["width"]), area.get("height", place["height"])
    root = Gdk.get_default_root_window()
    scale = root.get_scale_factor()
    # Round out to GDK units first, then trim any partial unit at the edges.
    left, top = x // scale, y // scale
    wide, high = (x + width + scale - 1) // scale - left, (y + height + scale - 1) // scale - top
    image = Gdk.pixbuf_get_from_window(root, left, top, wide, high)
    if image is None:
        fail("screenshot_failed", "The display could not be pictured")
    for _, rect in pill.pointers.values():
        if rect and below_sign(image, left, top, rect):
            fail("screenshot_failed", "The window under the attached pointer could not be pictured.")
    shown = below_sign(image, left, top, pill.place())
    image.new_subpixbuf(x % scale, y % scale, width, height).savev(message["path"], "png", [], [])
    answer = {"path": message["path"], "width": width, "height": height, "fileWritten": True, "area": bool(area)}
    if shown:
        answer["sign"] = [shown[0] * scale - x, shown[1] * scale - y, shown[2] * scale, shown[3] * scale]
    return answer


def public_app(app):
    return {"id": app.get("id"), "displayName": app.get("displayName"), "path": app.get("path"), "isRunning": bool(app.get("isRunning", True)), "pid": app.get("pid")}


def list_apps():
    running = running_apps()
    seen = {app["id"].casefold() for app in running}
    known = [entry for entry in desktop_entries() if not entry["hidden"] and entry["id"].casefold() not in seen]
    return {"apps": [public_app(app) for app in running + known[:400]]}


def identify(query):
    app = find_running(query)
    if app is None:
        entry = find_installed(query)
        app = entry and (next((item for item in running_apps() if item["id"] == entry["id"]), None) or entry)
    return {"app": public_app(app) if app else None}


def handle(message):
    cmd = message.get("cmd")
    query = message.get("query")
    if cmd == "stop_act":
        stopped_acts.difference_update(message.get("acts") or [])
        return {"ok": True}
    require_sign()
    if stopped():
        fail("stopped", "The call was stopped.")
    if cmd == "ping":
        ready()
        return {"platform": "linux", "display": display(), "wayland": wayland(), "atspi": Atspi is not None}
    if cmd == "list_apps":
        return list_apps()
    if cmd == "identify_app":
        return identify(query)
    if cmd == "app_icon":
        return {"png": app_icon(query)}
    if cmd == "person_idle":
        return {"seconds": idle_seconds()}
    if cmd == "lookup_running":
        app = find_running(query)
        return {"app": public_app(app) if app else None}
    if cmd == "app_terminated":
        return {"terminated": find_running(query) is None}
    if cmd == "is_loading":
        app = find_running(query)
        return {"loading": bool(app) and is_loading(app)}
    if cmd == "release_keys":
        release_keys()
        give_back()
        return {"ok": True}
    if cmd == "clipboard_get":
        return clipboard_get()
    if cmd == "clipboard_set":
        return {"ok": True, "put": clipboard_set(message)}
    if cmd == "cursor":
        need_pointer()
        place = dict(line.split("=", 1) for line in run(["xdotool", "getmouselocation", "--shell"]).stdout.splitlines() if "=" in line)
        return {"X": int(place["X"]), "Y": int(place["Y"])}
    if cmd == "screen_info":
        return screen_info()
    if cmd == "pill":
        return sign_is(message)
    if cmd == "pointer":
        pill.pointer(message["pointer"])
        return {"windows": pill.pointers}
    if cmd == "pill_card":
        pill.card(message.get("card"))
        return {}
    if cmd == "screen_app_at":
        pill.stand_clear((message["x"], message["y"]))
        if message.get("inWindow"):
            with windows() as x:
                app, part = window_hit(x, (message["x"], message["y"]), message["inWindow"]["id"], message["inWindow"]["pid"])
            return {"app": public_app(app) if app else None, "part": part}
        app = app_at(message["x"], message["y"])
        return {"app": public_app(app) if app else None}
    if cmd == "screen_window":
        need_pointer()
        return screen_window(message)
    if cmd == "screen_window_place":
        need_pointer()
        return screen_window_place(message)
    if cmd == "screen_picture":
        return screen_picture(message)
    if cmd == "screen_input":
        try:
            return screen_input(message)
        finally:
            pill.back()
    known = ("ensure_app", "tree", "screenshot", "click", "drag", "scroll", "type_text", "press_key", "set_value", "select_text", "secondary")
    if cmd not in known:
        fail("unknown_command", f"Unknown command {cmd}")
    # An act on an app that was read and has quit since says so; it does not open it again.
    if cmd == "ensure_app" and message.get("launch") is False:
        found = resolve(query)
        if not found.get("isRunning", True) or not found.get("pid"):
            fail("app_not_running", f"{found.get('displayName', query)} is not running, so nothing was done. Reading it again opens it.")
    attached = cmd in ("click", "drag", "scroll") and message.get("windowRef")
    app = resolve(query, launch=not attached)
    if attached:
        message = aim_at_window(app, message)
    if cmd == "ensure_app":
        if pill.pointers:
            pill.pointer(message.get("pointer"))
        return {"app": public_app(app)}
    if cmd == "tree":
        open_up(app)
        tree = build_tree(app)
        if tree["windowId"]:
            keep_contents(tree["windowId"])
            pill.pointer(message.get("pointer"), tree["windowRef"])
        return {"snapshot": tree}
    if cmd == "screenshot":
        shot = screenshot(app, message["path"])
        pill.pointer(message.get("pointer"), shot["windowRef"])
        return shot
    front = active_window()
    if front and front == window_of(app, title_of(app)):
        leave_to_person()  # the person may be working in this very app
    elif front and in_front["window"] is None:
        in_front.update(window=front, at=time.monotonic())
    gave_way["windows"] = windows_of(app.get("pid"))
    pointer = message.get("pointer")
    if pointer and str((pointer.get("window") or {}).get("id")) in gave_way["windows"]:
        pill.pointer(pointer, message.get("windowRef"))
    if cmd == "select_text":
        return select_text(app, message)
    made.update(holds=None, taken=None)
    if cmd == "click":
        how = click(app, message)
    elif cmd == "drag":
        how = drag(app, message)
        if pointer:
            pill.pointer({**pointer, "kind": "drop", "at": pointer["to"]}, message.get("windowRef"))
    elif cmd == "scroll":
        how = scroll(app, message)
    elif cmd == "type_text":
        how = type_text(app, message.get("text") or "", message.get("keys"))
    elif cmd == "press_key":
        how = press_key(app, message.get("combo"), message.get("duration") or 0, message.get("keys"), message.get("paste"))
    elif cmd == "set_value":
        how = set_value(app, int(message["elementIndex"]), message.get("value") or "")
    else:
        how = secondary(app, int(message["elementIndex"]), message["action"])
    holds = made["holds"]
    return {"ok": True, "how": how, **({} if holds is None else {"holds": holds[:2000]}), **({} if made["taken"] is None else {"taken": made["taken"]})}


accessibility_asked = False


def ready():
    """Joins the desktop, and has it switch accessibility on once there is one."""
    global accessibility_asked
    join_desktop()
    if Atspi is not None and not accessibility_asked and (display() or wayland()):
        accessibility_asked = True
        enable_accessibility()


def read_lines(lines):
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError as exc:
            lines.put(exc)
            continue
        if message.get("cmd") == "stop_act":
            stopped_acts.update(message.get("acts") or [])
        lines.put(message)
    lines.put(None)


def main():
    if os.environ.get("OPENSKY_POINTER_PICTURES"):
        return pointer_pictures(os.environ["OPENSKY_POINTER_PICTURES"])
    if "--pill" in sys.argv:
        return pill_process()
    if "--clipboard" in sys.argv:
        return clipboard_process()
    ready()
    lines = queue.Queue()
    threading.Thread(target=read_lines, args=(lines,), daemon=True).start()
    while True:
        message = lines.get()
        if message is None:
            return
        if isinstance(message, json.JSONDecodeError):
            reply(None, False, error={"code": "bad_json", "message": str(message)})
            continue
        begin_act(message)
        try:
            pill.prepare_pointer(message.get("pointer"))
            result = handle(message)
            require_sign()
            reply(message.get("id"), True, result)
        except DriverError as exc:
            reply(message.get("id"), False, error=exc.error)
        except Exception as exc:
            reply(message.get("id"), False, error={"code": "driver_error", "message": f"{type(exc).__name__}: {exc}"})
        current_act.update(id=None, owner=None, editOwner=None)


if __name__ == "__main__":
    main()
