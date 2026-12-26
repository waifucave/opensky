"""Exercise the Linux input loops with a recorder in place of xdotool. No desktop or driver process."""
import runpy


state = runpy.run_path("drivers/linux/driver.py")["drag_real"].__globals__
sent = []


def record(*args):
    sent.append(args)
    if args[0] == "click" or (args[0] == "mousemove" and args[1] == 30):
        state["stopped_acts"].add(1)


state["send"] = record
state["current_act"]["id"] = 1
state["drag_real"](0, 0, 120, 60)
assert sent[-2:] == [("mousemove", 30, 15), ("mouseup", 1)], sent
assert sent.count(("mousedown", 1)) == sent.count(("mouseup", 1)) == 1

sent.clear()
state["stopped_acts"].clear()
state["wheel_real"](10, 10, "down", 40)
clicks = [step for step in sent if step[0] == "click"]
assert len(clicks) == 1 and ("--repeat" not in clicks[0] or clicks[0][2] <= 5), sent

sent.clear()
state["drag_real"](0, 0, 120, 60)
assert not sent, sent
state["current_act"]["id"] = 2
state["drag_real"](0, 0, 120, 60)
assert sent[-2:] == [("mousemove", 120, 60), ("mouseup", 1)], sent

sent.clear()
state["current_act"]["id"] = 1
state["click_real"](60, 30, "left", 3, "shift", 1)
state["press_real"]("ctrl+a", 1)
assert not sent, sent
