"""Simulate the desktop and accessibility coordinates, without a display or an input channel."""
import runpy
from types import SimpleNamespace

state = runpy.run_path("drivers/linux/driver.py")["build_tree"].__globals__
app = {"pid": 42}
frame = SimpleNamespace(path="/frame/1", get_name=lambda: "Editor")
original = {"x": 100, "y": 80, "width": 320, "height": 200}
live = dict(original, x=-410, y=-10)
state.update(frame_of=lambda _: frame, window_of=lambda *_: "31", extents=lambda _: live)
ref = state["window_ref"](app, frame, "31", original)
message = dict(windowRef=ref, x=160, y=262, fromX=160, fromY=262, toX=200, toY=272)
aimed = state["aim_at_window"](app, message)
assert [aimed[k] for k in ("x", "y", "fromX", "fromY", "toX", "toY")] == [-350, 172, -350, 172, -310, 182]
assert state["aim_at_window"](app, aimed) == aimed
assert state["aim_at_window"](app, dict(aimed, cmd="screen_input"))["x"] == -350
try:
    state["aim_at_window"](app, dict(message, cmd="screen_input"))
except state["DriverError"] as error:
    assert error.error["code"] == "window_changed", error
else:
    raise AssertionError("the screen point moved")
for key, value in (("id", "32"), ("pid", 45), ("sheet", "/frame/2"), ("width", 500), ("height", 150)):
    try:
        state["aim_at_window"](app, dict(message, windowRef={**ref, key: value}))
    except state["DriverError"] as error:
        assert error.error["code"] == "window_changed", error
    else:
        raise AssertionError(key)
