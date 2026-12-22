// Renders a pair of reads with the current renderer and with the reference (the renderer as
// it was before its lookups were indexed) and compares every text. Shared by
// test/tree-linear.test.mjs and bench/tree-equality.mjs.
import assert from "node:assert/strict";
import * as current from "../../src/tree.mjs";
import * as reference from "./tree-reference.mjs";

const table = () => ({ byKey: new Map(), nextId: 0 });

/** Every text the renderer produces for a read and a second read of `next`. */
export function renderAll(impl, first, next, options = {}) {
  const ids = table();
  const a = impl.assignStableIds(structuredClone(first), ids);
  const b = impl.assignStableIds(structuredClone(next), ids);
  return {
    full: impl.formatTree(a, options),
    fullBounds: impl.formatTree(a, { ...options, showBounds: true }),
    fullNoFocus: impl.formatTree(a, { ...options, omitFocus: true }),
    second: impl.formatTree(b, options),
    diff: impl.diffTrees(a, b, options).text,
    same: impl.diffTrees(a, a, options).text,
    ids: JSON.stringify(b.nodes.map((node) => [node.index, node.driverIndex, node.key])),
    focused: String(b.focusedIndex),
  };
}

export function assertSame(first, next, label, options = {}) {
  const want = renderAll(reference, first, next, options);
  const got = renderAll(current, first, next, options);
  for (const key of Object.keys(want)) {
    // The reference repeated the whole list after any change of words; now the changes alone come when they are clearly
    // shorter (test/changes.test.mjs).
    if (key === "diff" && got.diff !== want.diff && got.diff.startsWith("The following is a diff")) {
      assert.equal(want.diff, want.second, `${label}: ${key} differs`);
      assert.ok(got.diff.length * 2 < want.diff.length, `${label}: the changes are not clearly shorter`);
      continue;
    }
    assert.equal(got[key], want[key], `${label}: ${key} differs`);
  }
}
