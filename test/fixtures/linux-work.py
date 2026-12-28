"""Count accessibility work on fake controls without an input or display connection."""
import json
import runpy
import sys
from types import SimpleNamespace

driver = runpy.run_path("drivers/linux/driver.py")["handle"].__globals__
counts = [0, 0, 0]
app = {"id": "test", "pid": 42}


class Item:
    busy = False
    role = "text"

    def get_role_name(self):
        return self.role

    def get_state_set(self):
        return SimpleNamespace(contains=lambda state: state == "busy" and self.busy)

    def get_name(self):
        return "Item"

    def get_description(self):
        return ""

    def get_parent(self):
        return None

    def do_action(self, action):
        assert self is items[250] and action == 0
        counts[2] += 1
        return True


items = [Item() for _ in range(500)]


def walk(_):
    counts[0] += 1
    return [(node, 0, None) for node in items]


def read(_):
    counts[1] += 1
    return "value"


driver.update(walk_tree=walk, find_running=lambda _: app, window_of=lambda *_: "1",
              text_value=read, action_names=lambda _: ["scrollDown"], stopped=lambda: False,
              Atspi=SimpleNamespace(StateType=SimpleNamespace(BUSY="busy")))
if sys.argv[1] == "loading":
    def loading():
        return driver["handle"]({"cmd": "is_loading", "query": "test"})["loading"]

    assert not loading()
    result = counts.copy()
    items[-1].busy = True
    assert loading()
    items[-1].busy = False
    for role in driver["LOADING_ROLES"]:
        items[-1].role = role
        assert loading()
    print(json.dumps(result))
else:
    assert driver["scroll"](app, {"elementIndex": 250, "direction": "down"}) == "background"
    print(json.dumps(counts))
