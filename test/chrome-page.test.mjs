import assert from "node:assert/strict";
import test from "node:test";
import { chromePage } from "../scripts/desktop-proof/chrome-page.mjs";

function snapshot(offset, usage) {
  const part = (at, role, name, parent = null) => ({
    index: offset + at, parentIndex: parent == null ? null : offset + parent, role, name, states: [],
  });
  return { windowRef: { id: 33, pid: 7 }, windowTitle: "OpenSky page", focusedIndex: 5 + offset, nodes: [
    { ...part(0, "page tab", "OpenSky page - Memory usage - " + usage), states: ["selected"] },
    part(1, "push button", "Close", 0), part(2, "document web", "OpenSky page"),
    part(3, "push button", "Save", 2), part(4, "text", "line 42 of a long page", 2),
    { ...part(5, "entry", "Name", 2), value: "Ada 123" },
  ] };
}

test("a new memory reading and new element numbers leave the page alone", () => {
  assert.deepEqual(chromePage(snapshot(0, "27.7 MB")), chromePage(snapshot(2500, "27.9 MB")));
});

test("a changed page, field, focus, selection, tab, order or window still counts", () => {
  const first = chromePage(snapshot(0, "27.7 MB"));
  for (const change of [
    (s) => { s.nodes[4].name = "line 43 of a long page"; },
    (s) => { s.nodes[5].value = "Ada 124"; },
    (s) => { s.focusedIndex = 2503; },
    (s) => { s.nodes[4].states = ["selected"]; },
    (s) => { s.nodes[0].name = "Another page"; },
    (s) => { s.nodes.splice(3, 0, ...s.nodes.splice(4, 1)); },
    (s) => { s.windowRef.id = 34; },
    (s) => { s.nodes[5].bounds = { x: 9, y: 1, width: 100, height: 24 }; },
  ]) {
    const next = snapshot(2500, "27.9 MB");
    change(next);
    assert.notDeepEqual(first, chromePage(next));
  }
  assert.throws(() => chromePage({ nodes: [] }), /Missing Chrome/);
});
