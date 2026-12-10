// Every accessibility tree in test/trees/ renders exactly as its golden .txt file next to it.
// The goldens are OpenSky's own output. After an intended change to the renderer, write them
// again with OPENSKY_UPDATE_GOLDEN=1 and read the diff before committing it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { assignStableIds, formatTree } from "../src/tree.mjs";

const dir = new URL("./trees/", import.meta.url);
const update = process.env.OPENSKY_UPDATE_GOLDEN === "1";

export function renderTreeFixture(fixture) {
  const snapshot = assignStableIds({
    appName: fixture.appName,
    windowTitle: fixture.windowTitle,
    window: fixture.window,
    focusedIndex: fixture.focusedDriverIndex ?? fixture.focusedIndex,
    nodes: fixture.nodes,
  }, null);
  return formatTree(snapshot, { omitFocus: fixture.omitFocus === true });
}

test("each tree in test/trees renders as its golden file", () => {
  const names = readdirSync(dir).filter((file) => file.endsWith(".json")).sort();
  assert.ok(names.length >= 10, `only ${names.length} trees`);
  for (const name of names) {
    const fixture = JSON.parse(readFileSync(new URL(name, dir), "utf8"));
    const rendered = renderTreeFixture(fixture);
    const golden = new URL(name.replace(/\.json$/, ".txt"), dir);
    if (update) writeFileSync(golden, rendered);
    assert.equal(rendered, readFileSync(golden, "utf8"), fixture.id);
  }
});
