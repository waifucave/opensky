"""The numbers of a list on fake controls, without an input or display connection."""
import json
import runpy
import sys
from types import SimpleNamespace

driver = runpy.run_path("drivers/linux/driver.py")["handle"].__globals__
app = {"id": "test", "pid": 42}
pressed = []


class Item:
    def __init__(self, name):
        self.name = name
        self.gone = False

    def get_role_name(self):
        if self.gone:
            raise RuntimeError("The application no longer exists")
        return "push button"

    def get_state_set(self):
        return SimpleNamespace(contains=lambda state: False)

    def get_name(self):
        return self.name

    def get_description(self):
        return ""

    def do_action(self, action):
        pressed.append(self.name)
        return True


items = [Item("Window"), Item("Save")]
driver.update(walk_tree=lambda _: [(node, 0, None) for node in items], window_of=lambda *_: "1", text_value=lambda _: "", state_names=lambda _: ["showing"],
              action_names=lambda _: ["press"], is_secure=lambda _: False, active_window=lambda: None, stopped=lambda: False,
              extents=lambda _: {"x": 0, "y": 0, "width": 10, "height": 10}, window_ref=lambda *_: {},
              Atspi=SimpleNamespace(StateType=SimpleNamespace(DEFUNCT="defunct")))


def press(index):
    try:
        return driver["click"](app, {"elementIndex": index})
    except driver["DriverError"] as error:
        return error.error["code"] + ": " + error.error["message"]


if len(sys.argv) > 1:
    def turned(takes):
        held = {"value": 30.0}
        driver["Atspi"].Value = SimpleNamespace(get_current_value=lambda _: held["value"], set_current_value=lambda _, value: held.update(value=value) if takes else True)
        try:
            return [driver["set_value"](app, 1, "70"), held["value"]]
        except driver["DriverError"] as error:
            return [error.error["message"], held["value"]]

    print(json.dumps([turned(True), turned(False)]))
    sys.exit()

driver["build_tree"](app)
items.insert(1, Item("Delete"))
answers = [press(1)]
items[2].gone = True
answers.append(press(1))
driver["build_tree"](app)
answers.append(press(1))
print(json.dumps({"pressed": pressed, "answers": answers}))
