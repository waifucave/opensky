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



# A field takes text in the background, or it is typed in front: never both, whatever the field makes of it.
class Field:
    def __init__(self, change, held=""):
        self.text, self.change, self.edits = held, change, 0

    def set_text_contents(self, text):
        self.edits += 1
        self.text = self.change(self.text, text)

    def set_caret_offset(self, _):
        pass

    def grab_focus(self):
        pass

    def get_state_set(self):
        return type("States", (), {"contains": lambda *_: False})()


def insert(node, start, value, _):
    node.set_text_contents(node.text[:start] + value + node.text[start:])


atspi = type("Atspi", (), {
    "Text": type("Text", (), {"get_caret_offset": lambda node: len(node.text), "get_n_selections": lambda _: 0}),
    "EditableText": type("EditableText", (), {"insert_text": insert, "delete_text": lambda *_: None}),
    "StateType": type("StateType", (), {"MULTI_LINE": 1})})
typed, stage = [], {"displayName": "Stage", "id": "stage"}
state.update(Atspi=atspi, full_text=lambda node: node.text, state_names=lambda _: ["editable"], refuse_secure=lambda _: None, type_real=typed.append)


def type_into(field, value, keys):
    """The caption with it, or whether the keyboard is needed."""
    state["typing_target"], state["made"]["holds"] = (lambda _: field), None
    try:
        return state["type_text"](stage, value, keys), state["made"]["holds"]
    except state["DriverError"] as refused:
        return refused.error["code"], None


capitals = Field(lambda _, new: new.upper())
assert type_into(capitals, "a", "ask") == ("background", "A") and (capitals.text, capitals.edits) == ("A", 1), capitals.text
assert type_into(capitals, "b", None) == ("background", "AB") and capitals.text == "AB" and not typed
plain = Field(lambda _, new: new)
assert type_into(plain, "a", "ask") == ("background", None) and (plain.text, plain.edits) == ("a", 1)
# One that takes nothing: the keyboard is asked for with the field as it was, and the second time nothing is tried again.
closed = Field(lambda old, _: old, "kept")
assert type_into(closed, "a", "ask") == ("needs_screen", None) and closed.text == "kept" and not typed
tries = closed.edits
assert type_into(closed, "a", 14) == ("foreground", None) and closed.edits == tries and typed == ["a"]
# One that was only slow has it by then.
assert type_into(closed, "b", "ask") == ("needs_screen", None)
closed.text = "keptb"
assert type_into(closed, "b", 14) == ("background", "keptb") and typed == ["a"]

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
