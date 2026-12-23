// The linear renderer prints exactly what the old one printed. test/fixtures/tree-reference.mjs
// is src/tree.mjs as it was before the lookups were indexed; every case here renders with both
// and compares the text byte for byte: full reads, reads with known ids, and diff reads.
// bench/tree-equality.mjs runs the same comparison at 5,000 and 20,000 nodes.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { assertSame } from "./fixtures/tree-compare.mjs";
import { syntheticSnapshot } from "../bench/synthetic.mjs";

test("the trees in test/trees render byte for byte as before", () => {
  const dir = new URL("./trees/", import.meta.url);
  let count = 0;
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".json")).sort()) {
    const fixture = JSON.parse(readFileSync(new URL(name, dir), "utf8"));
    if (!Array.isArray(fixture.nodes)) continue;
    const snapshot = {
      appName: fixture.appName,
      windowTitle: fixture.windowTitle,
      window: fixture.window,
      focusedIndex: fixture.focusedDriverIndex ?? fixture.focusedIndex,
      nodes: fixture.nodes,
    };
    assertSame(snapshot, snapshot, fixture.id, { omitFocus: fixture.omitFocus === true });
    assertSame({ ...snapshot, hidden: true }, snapshot, `${fixture.id} hidden`);
    count += 1;
  }
  assert.ok(count >= 10, `only ${count} fixtures had nodes`);
});

test("synthetic trees of 500 and 1,600 nodes render byte for byte as before, full and diff", () => {
  for (const count of [500, 1600]) {
    assertSame(syntheticSnapshot(count), syntheticSnapshot(count, { changed: 0.02 }), `plain ${count}`);
    // Not cut: a list with a web page in it is cut elsewhere than before, within the page first (tree-keys.test.mjs).
    assertSame(syntheticSnapshot(count, { mixed: true, seed: 3 }), syntheticSnapshot(count, { mixed: true, seed: 3, changed: 0.02 }), `mixed ${count}`, { budget: 1_000_000 });
  }
});

test("many small mixed trees render byte for byte as before", () => {
  for (let seed = 1; seed <= 150; seed += 1) {
    const count = 20 + (seed * 7) % 120;
    const title = seed % 5 === 0 ? "" : "Synthetic";
    const focused = seed % 4 === 0 ? null : seed % count;
    const first = syntheticSnapshot(count, { mixed: true, seed, title, focused });
    const next = syntheticSnapshot(count, { mixed: true, seed, title, focused, changed: 0.1 });
    assertSame(first, next, `seed ${seed}`);
    // A second tree with a different shape (nodes added and removed) as the diff's next read.
    assertSame(first, syntheticSnapshot(count + 5, { mixed: true, seed: seed + 1000, title, focused }), `seed ${seed} reshaped`);
  }
});
