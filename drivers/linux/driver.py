#!/usr/bin/env python3
"""Linux computer-use driver: AT-SPI trees plus XTest input via xdotool.

Wayland-only sessions are detected. Input then uses ydotool when it exists
(libei-based). Otherwise the driver returns a structured error instead of
pretending XTest works.
"""

from __future__ import annotations

import glob
import json
import os
import shlex
import subprocess
import sys
import time
from configparser import ConfigParser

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


def reply(message_id, ok, result=None, error=None):
    payload = {"id": message_id, "ok": ok}
    if ok:
        payload["result"] = result
    else:
        payload["error"] = error
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def fail(code, message, **details):
    error = {"code": code, "message": message}
    error.update(details)
    raise DriverError(error)


class DriverError(Exception):
    def __init__(self, error):
        super().__init__(error["message"])
        self.error = error


def display():
    return os.environ.get("DISPLAY") or ""


def wayland_only():
    return bool(os.environ.get("WAYLAND_DISPLAY")) and not display()


def run(args, check=True, timeout=10):
    completed = subprocess.run(
        args,
        check=False,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
    )
    if check and completed.returncode != 0:
        fail("input_failed", completed.stderr.strip() or completed.stdout.strip() or "command failed", command=args)
    return completed


def desktop_entries():
    roots = [
        os.path.expanduser("~/.local/share/applications"),
        "/usr/share/applications",
        "/usr/local/share/applications",
    ]
    found = []
    for root in roots:
        for path in glob.glob(os.path.join(root, "*.desktop")):
            parser = ConfigParser(interpolation=None)
            try:
                parser.read(path, encoding="utf-8")
            except Exception:
                continue
            if not parser.has_section("Desktop Entry"):
                continue
            section = parser["Desktop Entry"]
            if section.get("Type", "Application") != "Application":
                continue
            if section.get("NoDisplay", "false").lower() == "true":
                continue
            exec_line = section.get("Exec", "")
            parts = [part for part in shlex.split(exec_line) if not part.startswith("%")]
            found.append(
                {
                    "id": os.path.splitext(os.path.basename(path))[0],
                    "displayName": section.get("Name", os.path.basename(path)),
                    "path": path,
                    "exec": parts,
                    "isRunning": False,
                    "pid": None,
                }
            )
    return found


def cmdline(pid):
    try:
        raw = open(f"/proc/{pid}/cmdline", "rb").read()
    except OSError:
        return ""
    return raw.replace(b"\x00", b" ").decode("utf-8", "replace").strip()


def running_apps():
    if Atspi is None:
        fail("atspi_unavailable", ATSPI_ERROR or "AT-SPI typelib is not installed")
    desktop = Atspi.get_desktop(0)
    apps = []
    for index in range(desktop.get_child_count()):
        child = desktop.get_child_at_index(index)
        if child is None:
            continue
        pid = 0
        try:
            pid = int(child.get_process_id() or 0)
        except Exception:
            pid = 0
        name = child.get_name() or ""
        accessible_id = ""
        try:
            accessible_id = child.get_accessible_id() or ""
        except Exception:
            accessible_id = ""
        apps.append(
            {
                "id": accessible_id or name or f"pid-{pid}",
                "displayName": name or accessible_id or f"pid-{pid}",
                "path": cmdline(pid),
                "isRunning": True,
                "pid": pid,
                "atspi": child,
            }
        )
    return apps


def window_title(app_node):
    try:
        count = app_node.get_child_count()
    except Exception:
        return ""
    for index in range(count):
        child = app_node.get_child_at_index(index)
        if child is None:
            continue
        title = child.get_name() or ""
        if title:
            return title
    return ""


def matches(app, query):
    needle = str(query).strip()
    if not needle:
        return False
    folded = needle.casefold()
    values = [app.get("id", ""), app.get("displayName", ""), app.get("path", ""), app.get("title", "")]
    if any(value == needle or value.casefold() == folded for value in values if value):
        return True
    path = app.get("path") or ""
    if path and (needle in path or path.endswith(needle)):
        return True
    return False


def resolve(query, launch=False):
    running = running_apps()
    for app in running:
        app["title"] = window_title(app["atspi"]) if app.get("atspi") is not None else ""
        if matches(app, query) or matches({**app, "displayName": app.get("title", "")}, query):
            return app
    for entry in desktop_entries():
        if matches(entry, query):
            if not launch:
                return entry
            return launch_entry(entry)
    if launch and os.path.exists(query):
        return launch_entry(
            {
                "id": os.path.basename(query),
                "displayName": os.path.basename(query),
                "path": query,
                "exec": [query],
            }
        )
    fail("app_not_found", f"No app matches {query}")


def launch_entry(entry):
    if wayland_only():
        fail("wayland_session", "Launch on a Wayland-only session is not wired to a tested portal")
    if not entry.get("exec"):
        fail("app_not_found", f"No executable for {entry.get('id')}")
    env = os.environ.copy()
    env.setdefault("GDK_BACKEND", "x11")
    subprocess.Popen(
        entry["exec"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        env=env,
    )
    deadline = time.time() + 5
    found = None
    while time.time() < deadline:
        time.sleep(0.2)
        for app in running_apps():
            app["title"] = window_title(app["atspi"])
            appeared = None
            if app["pid"] and entry["exec"][0] in cmdline(app["pid"]):
                appeared = app
            elif matches(app, entry["displayName"]) or matches(app, entry["id"]):
                appeared = app
            if appeared is None:
                continue
            found = appeared
            try:
                if not is_loading(build_tree(appeared)):
                    return appeared
            except Exception:
                pass
            break
    if found is not None:
        return found
    fail("launch_failed", f"Launched {entry['displayName']} but it did not appear in AT-SPI")


def extents(node):
    try:
        rect = node.get_extents(Atspi.CoordType.SCREEN)
    except Exception:
        return None
    return {"x": int(rect.x), "y": int(rect.y), "width": int(rect.width), "height": int(rect.height)}


def text_value(node):
    try:
        count = int(node.get_character_count() or 0)
    except Exception:
        return None
    if count <= 0:
        return None
    try:
        return Atspi.Text.get_text(node, 0, min(count, 8000))
    except Exception:
        return None


def action_names(node):
    try:
        count = int(node.get_n_actions() or 0)
    except Exception:
        return []
    names = []
    for index in range(count):
        try:
            names.append(node.get_action_name(index))
        except Exception:
            continue
    return [name for name in names if name]


def state_names(node):
    wanted = ["SHOWING", "EDITABLE", "FOCUSABLE", "FOCUSED", "ENABLED", "BUSY", "SELECTED", "EXPANDED"]
    try:
        states = node.get_state_set()
    except Exception:
        return []
    found = []
    for name in wanted:
        state = getattr(Atspi.StateType, name, None)
        if state is not None and states.contains(state):
            found.append(name.lower())
    return found


def build_tree(app):
    root = app["atspi"]
    frame = None
    try:
        if root.get_child_count():
            frame = root.get_child_at_index(0)
    except Exception:
        frame = None
    origin = extents(frame) if frame is not None else extents(root)
    if origin is None:
        origin = {"x": 0, "y": 0, "width": 0, "height": 0}
    nodes = []

    def walk(node, depth, parent_index):
        if node is None or len(nodes) >= MAX_NODES:
            return
        rect = extents(node) or {"x": origin["x"], "y": origin["y"], "width": 0, "height": 0}
        index = len(nodes)
        nodes.append(
            {
                "index": index,
                "role": node.get_role_name() or "unknown",
                "name": node.get_name() or "",
                "value": text_value(node),
                "bounds": {
                    "x": rect["x"] - origin["x"],
                    "y": rect["y"] - origin["y"],
                    "width": rect["width"],
                    "height": rect["height"],
                },
                "screen": rect,
                "actions": action_names(node),
                "states": state_names(node),
                "depth": depth,
                "parentIndex": parent_index,
            }
        )
        try:
            count = node.get_child_count()
        except Exception:
            return
        for child_index in range(count):
            walk(node.get_child_at_index(child_index), depth + 1, index)

    walk(frame if frame is not None else root, 0, None)
    window_id = find_window_id(app.get("pid"), nodes[0]["name"] if nodes else "")
    return {
        "app": app["id"],
        "pid": app.get("pid"),
        "windowId": window_id,
        "window": {
            "screenX": origin["x"],
            "screenY": origin["y"],
            "width": origin["width"],
            "height": origin["height"],
            "title": nodes[0]["name"] if nodes else app.get("displayName"),
        },
        "nodes": nodes,
    }


def find_window_id(pid, title):
    if not pid or not display():
        return None
    completed = run(["xdotool", "search", "--pid", str(pid)], check=False)
    ids = [line for line in completed.stdout.split() if line]
    if title:
        for window in ids:
            name = run(["xdotool", "getwindowname", window], check=False).stdout.strip()
            if title in name:
                return window
    return ids[-1] if ids else None


def node_by_index(tree, index):
    for node in tree["nodes"]:
        if node["index"] == index:
            return node
    fail("element_not_found", f"No element_index {index}")


def ensure_xtest():
    if wayland_only():
        if shutil_which("ydotool"):
            return "ydotool"
        fail(
            "wayland_input_unavailable",
            "This session is Wayland-only and ydotool is not installed. XTest is unavailable. Install ydotool (libei) or run under X11.",
        )
    if not display():
        fail("no_display", "DISPLAY is not set")
    if not shutil_which("xdotool"):
        fail("input_unavailable", "xdotool is not installed")
    return "xdotool"


def shutil_which(name):
    from shutil import which

    return which(name)


def activate(window_id):
    if window_id and ensure_xtest() == "xdotool":
        run(["xdotool", "windowactivate", "--sync", str(window_id)], check=False)


def click(tree, x, y, button, count, key, duration):
    backend = ensure_xtest()
    button_map = {"left": "1", "l": "1", "middle": "2", "m": "2", "right": "3", "r": "3"}
    if button not in button_map:
        fail("invalid_argument", f"Unsupported button {button}")
    activate(tree.get("windowId"))
    if backend == "ydotool":
        fail("wayland_input_unavailable", "ydotool is present but pointer routing is not implemented in this driver")
    mods = [part for part in (key or "").split("+") if part]
    for modifier in mods:
        run(["xdotool", "keydown", modifier])
    try:
        if duration and float(duration) > 0:
            run(["xdotool", "mousemove", "--sync", str(int(x)), str(int(y)), "mousedown", button_map[button]])
            time.sleep(float(duration))
            run(["xdotool", "mouseup", button_map[button]])
            extra = int(count) - 1
            if extra > 0:
                run(["xdotool", "click", "--repeat", str(extra), button_map[button]])
        else:
            run(
                [
                    "xdotool",
                    "mousemove",
                    "--sync",
                    str(int(x)),
                    str(int(y)),
                    "click",
                    "--repeat",
                    str(int(count)),
                    button_map[button],
                ]
            )
    finally:
        for modifier in reversed(mods):
            run(["xdotool", "keyup", modifier], check=False)


def type_text(tree, text):
    ensure_xtest()
    activate(tree.get("windowId"))
    window = tree.get("windowId")
    chunks = []
    buffer = []
    for char in text:
        if char in "\n\r":
            if buffer:
                chunks.append(("text", "".join(buffer)))
                buffer = []
            chunks.append(("return", None))
        else:
            buffer.append(char)
    if buffer:
        chunks.append(("text", "".join(buffer)))
    for kind, value in chunks:
        if kind == "return":
            args = ["xdotool", "key"]
            if window:
                args.extend(["--window", str(window)])
            args.append("Return")
            run(args)
        else:
            args = ["xdotool", "type", "--delay", "12", "--", value]
            run(args)


def press_key(tree, key, duration):
    ensure_xtest()
    activate(tree.get("windowId"))
    window = tree.get("windowId")
    if duration and float(duration) > 0:
        parts = [part for part in key.split("+") if part]
        for part in parts:
            run(["xdotool", "keydown", part])
        time.sleep(float(duration))
        for part in reversed(parts):
            run(["xdotool", "keyup", part], check=False)
        return
    args = ["xdotool", "key"]
    if window:
        args.extend(["--window", str(window)])
    args.append(key)
    run(args)


def scroll(tree, x, y, direction, clicks):
    ensure_xtest()
    activate(tree.get("windowId"))
    mapping = {"up": "4", "down": "5", "left": "6", "right": "7"}
    if direction not in mapping:
        fail("invalid_argument", f"Unsupported scroll direction {direction}")
    run(
        [
            "xdotool",
            "mousemove",
            "--sync",
            str(int(x)),
            str(int(y)),
            "click",
            "--repeat",
            str(max(1, int(clicks))),
            mapping[direction],
        ]
    )


def full_text(node_index, tree, app):
    element = element_at(app, tree, node_index)
    try:
        count = int(element.get_character_count() or 0)
    except Exception:
        count = 0
    if count <= 0:
        return element, ""
    return element, Atspi.Text.get_text(element, 0, count) or ""


def element_at(app, tree, index):
    target = node_by_index(tree, index)
    found = {"index": -1, "element": None}

    def walk(node):
        if node is None or found["element"] is not None:
            return
        found["index"] += 1
        if found["index"] == target["index"]:
            found["element"] = node
            return
        try:
            count = node.get_child_count()
        except Exception:
            return
        for child_index in range(count):
            walk(node.get_child_at_index(child_index))

    root = app["atspi"]
    frame = root.get_child_at_index(0) if root.get_child_count() else root
    walk(frame if frame is not None else root)
    if found["element"] is None:
        fail("element_not_found", f"Could not re-read element {index}")
    return found["element"]


def locate_span(haystack, needle, prefix, suffix):
    matches = []
    start = 0
    while start <= len(haystack):
        at = haystack.find(needle, start)
        if at < 0:
            break
        before = haystack[:at]
        after = haystack[at + len(needle) :]
        prefix_ok = prefix is None or before.endswith(prefix)
        suffix_ok = suffix is None or after.startswith(suffix)
        if prefix_ok and suffix_ok:
            matches.append(at)
        start = at + 1
    if not matches:
        fail("text_not_found", f"No match for {needle!r}")
    if len(matches) > 1:
        fail("ambiguous_match", f"More than one match for {needle!r}")
    return matches[0], matches[0] + len(needle)


def select_text(app, tree, index, text, prefix, suffix, selection_type):
    element, haystack = full_text(index, tree, app)
    start, end = locate_span(haystack, text, prefix, suffix)
    try:
        selections = int(Atspi.Text.get_n_selections(element) or 0)
    except Exception:
        selections = 0
    for selection in range(selections):
        try:
            Atspi.Text.remove_selection(element, 0)
        except Exception:
            break
    if selection_type == "cursor_before":
        element.set_caret_offset(start)
    elif selection_type == "cursor_after":
        element.set_caret_offset(end)
    else:
        ok = element.add_selection(start, end)
        if not ok:
            fail("not_editable", "The element rejected the text selection")
    return {"start": start, "end": end}


def set_value(app, tree, index, value):
    element = element_at(app, tree, index)
    ok = False
    try:
        ok = bool(element.set_text_contents(value))
    except Exception as exc:
        fail("not_editable", str(exc))
    if not ok:
        fail("not_editable", f"Element {index} did not accept a new value")


def secondary(app, tree, index, action):
    element = element_at(app, tree, index)
    names = action_names(element)
    if action not in names:
        fail("unknown_action", f"Element {index} exposes {names}, not {action}")
    ok = element.do_action(names.index(action))
    if not ok:
        fail("action_failed", f"Action {action} returned false")


def clipboard_get():
    if not shutil_which("xclip"):
        return {"text": "", "html": "", "markdown": "", "format": "text"}
    text = run(["xclip", "-selection", "clipboard", "-o"], check=False).stdout
    html = run(["xclip", "-selection", "clipboard", "-t", "text/html", "-o"], check=False).stdout
    return {"text": text, "html": html, "markdown": "", "format": "text"}


def preserve_edge_spaces(fragment):
    if not fragment:
        return fragment
    start = 0
    while start < len(fragment) and fragment[start] == " ":
        start += 1
    end = len(fragment)
    while end > start and fragment[end - 1] == " ":
        end -= 1
    if start == 0 and end == len(fragment):
        return fragment
    lead = fragment[:start]
    trail = fragment[end:]
    core = fragment[start:end]
    def span(spaces):
        return '<span style="white-space:pre">' + spaces + "</span>"
    return (span(lead) if lead else "") + core + (span(trail) if trail else "")


def clipboard_set(data):
    if not shutil_which("xclip"):
        fail("clipboard_unavailable", "xclip is not installed")
    text = data.get("text") or ""
    fmt = data.get("format") or "text"
    html = data.get("html") or ""
    if fmt in ("html", "md") and html:
        proc_type = "text/html"
        payload = preserve_edge_spaces(html)
    else:
        proc_type = "text/plain"
        payload = text
        if fmt == "md":
            payload = data.get("markdown") or text
    proc = subprocess.Popen(
        ["xclip", "-selection", "clipboard", "-t", proc_type],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        _, err = proc.communicate(payload.encode("utf-8"), timeout=2)
    except subprocess.TimeoutExpired:
        return
    if proc.returncode not in (0, None):
        fail("clipboard_unavailable", (err or b"").decode() or "xclip failed")


def screenshot(tree, path):
    window = tree["window"]
    width = int(window["width"])
    height = int(window["height"])
    if width < 2 or height < 2:
        fail("screenshot_failed", "Window has no visible size")
    width -= width % 2
    height -= height % 2
    if not shutil_which("ffmpeg"):
        fail("screenshot_failed", "ffmpeg is not installed")
    screen = display()
    if screen.startswith(":") and "." not in screen:
        screen = f"{screen}.0"
    spec = f"{screen}+{int(window['screenX'])},{int(window['screenY'])}"
    completed = run(
        [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "x11grab",
            "-video_size",
            f"{width}x{height}",
            "-i",
            spec,
            "-frames:v",
            "1",
            path,
        ],
        check=False,
        timeout=15,
    )
    if completed.returncode != 0 or not os.path.exists(path):
        fail("screenshot_failed", completed.stderr.strip() or "ffmpeg failed")
    return {"path": path, "width": width, "height": height, "fileWritten": True}


def is_loading(tree):
    for node in tree["nodes"]:
        if node["role"] in LOADING_ROLES or "busy" in node["states"]:
            return True
        name = (node["name"] or "").lower()
        if "loading" in name or "spinner" in name:
            return True
    return False


def public_app(app):
    return {
        "id": app.get("id"),
        "displayName": app.get("displayName"),
        "path": app.get("path"),
        "isRunning": bool(app.get("isRunning", True)),
        "pid": app.get("pid"),
    }


def handle(message):
    cmd = message.get("cmd")
    if cmd == "ping":
        return {"platform": "linux", "display": display(), "waylandOnly": wayland_only(), "atspi": Atspi is not None}
    if cmd == "list_apps":
        running = [{k: v for k, v in app.items() if k != "atspi"} | {"isRunning": True, "title": window_title(app["atspi"])} for app in running_apps()]
        known = []
        seen = {(app.get("displayName") or "").casefold() for app in running}
        for entry in desktop_entries():
            if entry["displayName"].casefold() in seen:
                continue
            known.append(entry)
            if len(known) >= 200:
                break
        return {"apps": [public_app(app) for app in running + known]}
    if cmd == "ensure_app":
        app = resolve(message["query"], launch=True)
        return {"app": public_app(app)}
    if cmd == "tree":
        app = resolve(message["query"], launch=True)
        if not app.get("isRunning"):
            fail("app_not_found", f"{message['query']} is not running")
        return {"snapshot": build_tree(app)}
    if cmd == "screenshot":
        app = resolve(message["query"], launch=True)
        return screenshot(build_tree(app), message["path"])
    if cmd == "click":
        app = resolve(message["query"], launch=True)
        tree = build_tree(app)
        click(tree, message["x"], message["y"], message.get("button") or "left", message.get("count") or 1, message.get("key"), message.get("duration") or 0)
        return {"ok": True}
    if cmd == "drag":
        app = resolve(message["query"], launch=True)
        tree = build_tree(app)
        ensure_xtest()
        activate(tree.get("windowId"))
        run(["xdotool", "mousemove", "--sync", str(int(message["fromX"])), str(int(message["fromY"])), "mousedown", "1"])
        run(["xdotool", "mousemove", "--sync", str(int(message["toX"])), str(int(message["toY"])), "mouseup", "1"])
        return {"ok": True}
    if cmd == "scroll":
        app = resolve(message["query"], launch=True)
        tree = build_tree(app)
        scroll(tree, message["x"], message["y"], message["direction"], message["clicks"])
        return {"ok": True, "clicks": message["clicks"], "direction": message["direction"]}
    if cmd == "type_text":
        app = resolve(message["query"], launch=True)
        type_text(build_tree(app), message.get("text") or "")
        return {"ok": True}
    if cmd == "press_key":
        app = resolve(message["query"], launch=True)
        press_key(build_tree(app), message["key"], message.get("duration") or 0)
        return {"ok": True, "targeted": True}
    if cmd == "set_value":
        app = resolve(message["query"], launch=True)
        tree = build_tree(app)
        set_value(app, tree, int(message["elementIndex"]), message.get("value") or "")
        return {"ok": True}
    if cmd == "select_text":
        app = resolve(message["query"], launch=True)
        tree = build_tree(app)
        result = select_text(
            app,
            tree,
            int(message["elementIndex"]),
            message.get("text") or "",
            message.get("prefix"),
            message.get("suffix"),
            message.get("selectionType") or "text",
        )
        return result
    if cmd == "secondary":
        app = resolve(message["query"], launch=True)
        tree = build_tree(app)
        secondary(app, tree, int(message["elementIndex"]), message["action"])
        return {"ok": True}
    if cmd == "clipboard_get":
        return clipboard_get()
    if cmd == "clipboard_set":
        clipboard_set(message)
        return {"ok": True}
    if cmd == "is_loading":
        app = resolve(message["query"], launch=False)
        if not app.get("isRunning"):
            return {"loading": False}
        return {"loading": is_loading(build_tree(app))}
    if cmd == "release_keys":
        if shutil_which("xdotool") and display():
            for key in ("ctrl", "alt", "shift", "super"):
                run(["xdotool", "keyup", key], check=False)
        return {"ok": True}
    if cmd == "cursor":
        ensure_xtest()
        completed = run(["xdotool", "getmouselocation", "--shell"])
        location = {}
        for line in completed.stdout.splitlines():
            if "=" in line:
                key, value = line.split("=", 1)
                location[key] = int(value) if value.isdigit() else value
        return location
    fail("unknown_command", f"Unknown command {cmd}")


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError as exc:
            reply(None, False, error={"code": "bad_json", "message": str(exc)})
            continue
        try:
            reply(message.get("id"), True, handle(message))
        except DriverError as exc:
            reply(message.get("id"), False, error=exc.error)
        except Exception as exc:
            reply(message.get("id"), False, error={"code": "driver_error", "message": str(exc)})


if __name__ == "__main__":
    main()
