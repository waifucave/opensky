"""Compare single routes. Run only on a fresh GitHub-hosted desktop."""
from collections import Counter
import ctypes
import itertools
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

if os.environ.get("PROBE_HOST") != "github-hosted" or os.environ.get("GITHUB_ACTIONS") != "true":
    raise SystemExit("Actions only")

import objc
import AppKit as A
import Quartz as Q
from Foundation import NSDate, NSDefaultRunLoopMode, NSNotificationCenter

probe = ctypes.CDLL(os.path.join(os.environ["RUNNER_TEMP"], "probe.dylib"))
probe.sendMouse.restype = None
version = subprocess.check_output(["sw_vers", "-productVersion"], text=True).strip()
build = subprocess.check_output(["sw_vers", "-buildVersion"], text=True).strip()
app = A.NSApplication.sharedApplication()
app.setActivationPolicy_(A.NSApplicationActivationPolicyRegular)
win = A.NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
    ((0, 0), (400, 310)), A.NSWindowStyleMaskTitled | A.NSWindowStyleMaskResizable,
    A.NSBackingStoreBuffered, False)
win.setTitle_("Typing")
win.setCollectionBehavior_(A.NSWindowCollectionBehaviorFullScreenPrimary)
box = A.NSTextField.alloc().initWithFrame_(((20, 50), (350, 28)))
win.contentView().addSubview_(box)
app.finishLaunching()
losses = []
center = NSNotificationCenter.defaultCenter()
observers = [center.addObserverForName_object_queue_usingBlock_(name, None, None, lambda n: losses.append(1))
             for name in (A.NSApplicationDidResignActiveNotification, A.NSWindowDidResignKeyNotification)]


def front():
    return A.NSWorkspace.sharedWorkspace().frontmostApplication().processIdentifier() == os.getpid()


def pump(seconds):
    end = time.monotonic() + seconds
    with objc.autorelease_pool():
        while time.monotonic() < end:
            event = app.nextEventMatchingMask_untilDate_inMode_dequeue_(
                A.NSEventMaskAny, NSDate.dateWithTimeIntervalSinceNow_(max(0, end-time.monotonic())),
                NSDefaultRunLoopMode, True)
            if event is not None:
                app.sendEvent_(event)
        app.updateWindows()


def place(where):
    height = A.NSScreen.screens()[0].frame().size.height
    win.setFrameTopLeftPoint_((40 if where == "covered" else 450, height-60))
    app.activateIgnoringOtherApps_(True)
    win.makeKeyAndOrderFront_(None)
    win.makeFirstResponder_(box)
    pump(.55)


def stack():
    windows = Q.CGWindowListCopyWindowInfo(Q.kCGWindowListOptionOnScreenOnly, 0)
    return [int(w[Q.kCGWindowNumber]) for w in windows]


def reset_order(wid, cover):
    # AppKit can order the drawing above a still-key text field. The next
    # press needs a fresh baseline even when the front PID never changed.
    order = stack()
    if cover in order and wid in order and order.index(cover) < order.index(wid):
        return
    win.orderFrontRegardless()
    pump(.01)
    order = stack()
    if cover not in order or wid not in order or order.index(cover) > order.index(wid):
        raise RuntimeError("Could not establish the typing window above the target")


def ready(root):
    return json.loads((root / "state").read_text())


def letters():
    return str(box.currentEditor().string() if box.currentEditor() else box.stringValue())


def check(qt, raw, expected, state):
    downs = [e for e in qt if e["kind"] != "up"]
    ups = [e for e in qt if e["kind"] == "up"]
    def hits(events):
        return Counter(tuple(e["point"]) for e in events)
    d, u = hits(downs), hits(ups)
    raw_down = [l.split() for l in raw if l.startswith("1 ")]
    expected_screen = [(state["x"]+x, state["y"]+y) for x, y in expected]
    stamps = [float(l[7]) for l in raw_down]
    return dict(down=len(downs), up=len(ups), once=sum(d[p] == u[p] == 1 for p in expected),
                extra=sum(max(0, n-1) for n in d.values()), wrong=sum(n for p, n in d.items() if p not in expected),
                double=sum(e["kind"] == "double" for e in downs),
                ordered=[(e["kind"], tuple(e["point"])) for e in qt] ==
                        [(k, p) for p in expected for k in ("down", "up")],
                screen=[tuple(e["screen"]) for e in downs] == expected_screen,
                cursorQt=sum(e["qt"] == e["screen"] for e in downs),
                cursorNS=sum(e["ns"] == e["screen"] for e in downs),
                hid=sum(bool(e["buttons"] & 1) for e in downs),
                combined=sum(bool(e["buttons"] & 2) for e in downs),
                active=sum(e["active"] for e in downs), key=sum(e["key"] for e in downs),
                qtActive=sum(e["qtActive"] for e in downs),
                localWid=sum(int(l[1]) == state["window"] for l in raw_down),
                rawFields=Counter(",".join(l[4:7]) for l in raw_down).most_common(3),
                increasing=all(b > a for a, b in zip(stamps, stamps[1:])),
                rawActive=sum(int(l[8]) for l in raw_down), rawKey=sum(int(l[9]) for l in raw_down),
                first=raw_down[:1], last=raw_down[-1:], sample=downs[:1])


def trial(root, proc, where, sky, move, focus):
    label = ("SL" if sky else "CG") + ("+move" if move else "") + ("+focus" if focus else "")
    row = dict(os=version, build=build, where=where, route=label)
    win.makeFirstResponder_(None)
    box.setStringValue_("")
    win.makeFirstResponder_(box)
    pump(.25)
    state = ready(root)
    wid = state["window"]
    cover = win.windowNumber()
    same_space = where in ("visible", "covered")
    if same_space:
        reset_order(wid, cover)
    z = stack()
    if not front() or not app.isActive() or not win.isKeyWindow() or cover not in z or not box.currentEditor():
        return dict(row, skip="typing fixture not ready")
    if state["active"] or state["key"] or state["mini"] != (where == "mini"):
        return dict(row, skip="target state", state=state)
    if same_space:
        if wid not in z or z.index(wid) < z.index(cover) or not state["space"]:
            return dict(row, skip="stack", state=state)
        f = win.frame()
        y = A.NSScreen.screens()[0].frame().size.height - state["y"] - 180
        area = ((state["x"], y), (280, 180))
        if not (A.NSContainsRect(f, area) if where == "covered" else not A.NSIntersectsRect(f, area)):
            return dict(row, skip="geometry", state=state)
    elif wid in z or (where == "space" and state["space"]):
        return dict(row, skip="placement unavailable", state=state)
    caps = probe.prepare(proc.pid, wid)
    if not caps:
        raise RuntimeError("No existing AX/post access or window location function")
    if (sky and not caps & 2) or (focus and not caps & 4):
        return dict(row, skip="symbol or process serial unavailable", caps=caps)

    raw = root / "raw"
    qt = root / "qt"
    raw_offset = raw.stat().st_size
    qt_offset = qt.stat().st_size
    losses.clear()
    pointer = tuple(A.NSEvent.mouseLocation())
    changed = Counter()
    sent = 0

    def observe():
        order = stack()
        above = wid in order and (cover not in order or order.index(wid) < order.index(cover))
        changed["raise"] += above
        changed["appeared"] += where in ("space", "mini") and wid in order
        changed["front"] += not front()
        changed["keyLost"] += not win.isKeyWindow() or not app.isActive()
        changed["pointer"] += pointer != tuple(A.NSEvent.mouseLocation())
        return above

    # Widely separated successive points, no extra identifying event fields.
    points = [(12 + (i*73 % 20)*13, 16 + (i*73 % 200 // 20)*16) for i in range(200)]
    for x, y in points:
        if same_space:
            reset_order(wid, cover)
        if proc.poll() is not None or not win.isKeyWindow() or not front():
            raise RuntimeError(f"Fixture lost before press {where} {label} {x} {y}")
        args = (state["x"]+x, state["y"]+y, state["left"], state["top"])
        if focus:
            changed["focusErrors"] += probe.notice(1) != 0
            pump(.025)
        if move:
            probe.sendMouse(sky, True, *args)
            pump(.012)
        before = observe()
        changed["aboveBeforeDown"] += before
        sent += probe.typeLetter()
        probe.sendMouse(sky, False, *args)
        pump(.013)
        after_pair = observe()
        if focus:
            changed["focusErrors"] += probe.notice(0) != 0
            pump(.015)
        at_end = observe() if focus else after_pair
        changed["raisedTrials"] += before or after_pair or at_end
    pump(.4)
    observe()
    after = ready(root)
    if proc.poll() is not None:
        raise RuntimeError("target exited")
    sensors = {k: v - state["sensors"][k] if min(v, state["sensors"][k]) >= 0 else None
               for k, v in after["sensors"].items()}
    qt_events = [json.loads(l) for l in qt.read_bytes()[qt_offset:].splitlines()]
    result = check(qt_events, raw.read_bytes()[raw_offset:].decode().splitlines(), points, state)
    return dict(row, **result, **sensors, **changed, sent=sent, letters=len(letters()),
                typed=letters() == "a"*200, losses=len(losses), restored=not after["active"] and not after["key"],
                stable=all(after[k] == state[k] for k in ("window", "x", "y", "space", "mini")))


def run(where):
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        proc = subprocess.Popen([sys.executable, "target.py", folder, where])
        try:
            for _ in range(150):
                if (root / "state").exists() or proc.poll() is not None:
                    break
                pump(.1)
            place(where)
            if where == "space":
                win.toggleFullScreen_(None)
                pump(2)
            print("SETUP", where, ready(root))
            for focus, move, sky in itertools.product((False, True), repeat=3):
                result = trial(root, proc, where, sky, move, focus)
                print("RESULT", json.dumps(result))
                results.append(result)
        finally:
            proc.terminate()
            proc.wait(timeout=10)


results = []
for where in ("visible", "covered", "mini", "space"):
    run(where)
if sum("skip" not in row for row in results) != 32:
    raise RuntimeError("Incomplete matrix, see skip reasons")
