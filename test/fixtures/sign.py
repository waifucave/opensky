"""The Linux driver's sign and what it lets through, with a recorder in place of xdotool and of the drawing process. No desktop."""
import runpy
import threading
import time

state = runpy.run_path("drivers/linux/driver.py")["handle"].__globals__
sent, shown, said = [], [], []
state["send"] = lambda *args: sent.append(args)
state["write_line"] = said.append
state["pill"].show = lambda message: shown.append(message["name"]) or {"windows": [1]}
state["pill"].hide = lambda: shown.append(None)
handle, press_real, person_stopped, act = state["handle"], state["press_real"], state["person_stopped"], state["current_act"]
MAPLE, FIG = {"name": "Maple", "seconds": 60}, {"name": "Fig", "seconds": 60}


def pill(**message):
    act.update(id=1, owner=None)
    return handle({"cmd": "pill", **message})


# The newest word counts, whatever comes in after it.
assert pill(number=10, owner=10, **MAPLE)["applied"] is True
assert pill(number=9, owner=9, **FIG) == {"applied": False}
assert shown == ["Maple"], shown

# A key held for ten seconds ends with the person's press on that one's sign, and theirs alone.
act.update(id=5, owner=10)
threading.Timer(0.1, lambda: person_stopped(10)).start()
began = time.monotonic()
press_real("w", 10)
assert time.monotonic() - began < 2 and [step[0] for step in sent] == ["keydown", "keyup"], sent
assert said == [{"event": "stop_pressed", "owner": 10}], said

# What was still in line for them is neither shown nor done; the next one's is.
assert pill(number=11, owner=10, **MAPLE)["stopped"] is True and shown[-1] is None
sent.clear()
act.update(id=6, owner=10)
press_real("w", 1)
assert not sent, sent
assert pill(number=12, owner=12, **FIG)["applied"] is True and shown[-1] == "Fig"
act.update(id=6, owner=12)
press_real("w", 0)
assert [step[0] for step in sent] == ["keydown", "keyup"], sent
# Another session's act in the background is nobody's on the screen.
act.update(id=7, owner=None)
assert not state["stopped"]()
assert pill(number=13) == {"applied": True, "stopped": False} and shown[-1] is None

# An attached app that has to come forward says so first, with nothing done.
sent.clear()
state.update(need_pointer=lambda: None, window_of=lambda *_: "7", title_of=lambda _: "", typing_target=lambda _: None,
             screen_displays=lambda: [{"id": 22, "x": -800, "y": -600, "width": 800, "height": 600}],
             run=lambda *_, **__: type("Done", (), {"stdout": "X=-700\nY=-500\nWIDTH=100\nHEIGHT=100\n"})())
came = []
state["bring_forward"] = lambda *_: came.append(True)
state["gave_way"].update(person=None)
for attempt in (lambda: state["press_key"]({"displayName": "Stage", "id": "stage"}, "w", 1, "ask"), lambda: state["type_text"]({"displayName": "Stage", "id": "stage"}, "hello", "ask")):
    try:
        attempt()
        raise AssertionError("it went on")
    except state["DriverError"] as refused:
        assert (refused.error["code"], refused.error["display"]) == ("needs_screen", 22), refused.error
assert not sent and not came
act.update(id=8, owner=14)
assert state["press_key"]({"displayName": "Stage", "id": "stage"}, "w", 0, 14) == "foreground" and came == [True]

# Where the pill stands: off both ends of a drag, also on a narrow display, or not at all.
place, ends = state["pill_place"], [(320, 26), (460, 146)]
at = place((0, 0, 640, 480), 360, 36, 8, None, ends)
assert at and not any(at[0] - 12 <= x < at[0] + 372 and at[1] - 12 <= y < at[1] + 48 for x, y in ends), at
assert place((0, 0, 640, 480), 620, 36, 8, None, ends) is None
assert place((0, 0, 1280, 900), 360, 36, 8, None, []) == [460, 8]

# A picture under it is whole only where every point is really there.
opaque = state["opaque"]
assert opaque(bytes([1, 2, 3, 255] * 6), 3, 2, 12) and not opaque(bytes([1, 2, 3, 255] * 5 + [1, 2, 3, 254]), 3, 2, 12)
print("sign: all right")
