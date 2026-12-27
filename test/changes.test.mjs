import assert from "node:assert/strict";
import test from "node:test";
import { assignStableIds, createIdTable, diffTrees, formatTree, renderTreeRead } from "../src/tree.mjs";
import { syntheticSnapshot } from "../bench/synthetic.mjs";

const window = { index: 0, role: "standard window", name: "List", parentIndex: null };
const row = (index, name, value = "") => ({ index, role: "text entry area", name, value, parentIndex: 0 });
const rows = (count) => Array.from({ length: count }, (_, i) => row(i + 1, `Field ${i + 1}`, `value ${i + 1}`));
const read = (table, nodes) => assignStableIds({ window: { title: "List" }, title: "List", nodes: nodes.map((node, i) => ({ ...node, index: i })) }, table);

test("a later read shows what changed, what is new and what is gone, by the same numbers", () => {
  const table = createIdTable();
  const first = read(table, [window, ...rows(40)]);
  const next = rows(40).filter((node) => node.name !== "Field 7");
  next[2] = { ...next[2], value: "new words" };
  const second = read(table, [window, ...next, row(99, "Added", "x")]);
  const { kind, text } = diffTrees(first, second);
  assert.equal(kind, "diff");
  const at = (snapshot, name) => snapshot.nodes.find((node) => node.name === name).index;
  assert.match(text, new RegExp(`^~\\t${at(first, "Field 3")} .*new words`, "m"));
  assert.match(text, new RegExp(`^\\+\\t${at(second, "Added")} .*Added`, "m"));
  assert.match(text, new RegExp(`^Removed: ${at(first, "Field 7")}$`, "m"));
  assert.equal(at(first, "Field 20"), at(second, "Field 20"), "what is not repeated keeps its number");
  assert.equal(text.includes("Field 20"), false);
});

test("the whole list comes again when most of it changed or it is short", () => {
  const table = createIdTable();
  const first = read(table, [window, ...rows(40)]);
  assert.equal(diffTrees(first, read(table, [window, ...rows(40).map((node) => ({ ...node, value: `${node.value} now` }))])).kind, "full");
  const small = createIdTable();
  assert.equal(diffTrees(read(small, [window, row(1, "Body", "a")]), read(small, [window, row(1, "Body", "b")])).kind, "full");
});

test("a single render gives the same full text and diff, even past the visible line budget", () => {
  const ids = createIdTable();
  const first = assignStableIds(syntheticSnapshot(500, { mixed: true, seed: 3 }), ids);
  const changed = assignStableIds(syntheticSnapshot(500, { mixed: true, seed: 3, changed: 1 }), ids);
  const focused = { ...first, focusedIndex: first.nodes.at(-1).index };
  for (const options of [{}, { showBounds: true }, { budget: 1200 }, { omitFocus: true }]) {
    const previous = { snapshot: first, fullText: formatTree(first, options), read: true };
    for (const next of [changed, focused, { ...changed, windowTitle: "Another window" }]) {
      const { rendered, full, same } = renderTreeRead(previous, next, options);
      assert.equal(full, formatTree(next, options));
      // The focused line itself can displace a menu row at the budget boundary.
      const body = (text) => text.split("\n\nThe focused UI element is")[0];
      assert.equal(same, body(previous.fullText) === body(full));
      assert.deepEqual(rendered, diffTrees(first, next, options));
      assert.deepEqual(renderTreeRead({ ...previous, read: false }, next, options).rendered, { kind: "full", text: full });
      assert.deepEqual(renderTreeRead(previous, next, { ...options, disableDiff: true }).rendered, { kind: "full", text: full });
    }
  }
});
