// The renderer before and after it was made linear, on the same trees in the same process:
// every text (full read, full with bounds, without focus, second read with known ids, diff
// read, unchanged diff) must be byte-identical, but that a diff read may give the changes alone; each side is timed.
//   node bench/tree-equality.mjs [--sizes 500,1600,5000,20000] [--modes plain,mixed]
// The reference is test/fixtures/tree-reference.mjs (src/tree.mjs before the change).
import { agrees, renderAll } from "../test/fixtures/tree-compare.mjs";
import * as current from "../src/tree.mjs";
import * as reference from "../test/fixtures/tree-reference.mjs";
import { createRun, flag, now } from "./lib.mjs";
import { syntheticSnapshot } from "./synthetic.mjs";

const argv = process.argv.slice(2);
const sizes = String(flag(argv, "sizes", "500,1600,5000,20000")).split(",").map(Number);
const modes = String(flag(argv, "modes", "plain,mixed")).split(",");
const run = createRun("tree-equality", { sizes, modes });
let failures = 0;

for (const count of sizes) {
  for (const mode of modes) {
    const options = mode === "mixed" ? { mixed: true, seed: 3 } : {};
    const first = syntheticSnapshot(count, options);
    const next = syntheticSnapshot(count, { ...options, changed: 0.02 });
    let started = now();
    const want = renderAll(reference, first, next);
    const before = now() - started;
    started = now();
    const got = renderAll(current, first, next);
    const after = now() - started;
    const differing = Object.keys(want).filter((key) => !agrees(got, want, key));
    if (differing.length) failures += 1;
    const verdict = differing.length ? `DIFFERS in ${differing.join(", ")}` : "identical";
    const chars = Object.values(want).reduce((sum, text) => sum + text.length, 0);
    run.row(`${mode} ${count} before: 2 reads, 4 formats, 2 diffs`, [before], { nodes: count });
    run.row(`${mode} ${count} after:  same work`, [after], { nodes: count, note: `${verdict}, ${chars} chars compared, ${(before / after).toFixed(0)}x` });
  }
}
run.note("byte-identical", failures === 0);
run.save();
process.exit(failures === 0 ? 0 : 1);
