// Where the renderer's time goes. Run under the V8 profiler, then summarize:
//   node --cpu-prof --cpu-prof-dir <dir> bench/profile-tree.mjs [--nodes 1600]
//   node bench/profile-tree.mjs --summarize <dir>/<file>.cpuprofile
import { readFileSync } from "node:fs";
import { assignStableIds, diffTrees, formatTree } from "../src/tree.mjs";
import { flag } from "./lib.mjs";
import { syntheticSnapshot } from "./synthetic.mjs";

const argv = process.argv.slice(2);
const summarize = flag(argv, "summarize", null);
if (summarize) {
  const profile = JSON.parse(readFileSync(summarize, "utf8"));
  const self = new Map();
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const interval = (profile.endTime - profile.startTime) / Math.max(1, profile.samples.length) / 1000;
  for (const id of profile.samples) {
    const frame = byId.get(id).callFrame;
    const key = `${frame.functionName || "(anonymous)"} ${frame.url.split("/").slice(-2).join("/")}:${frame.lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + interval);
  }
  const total = [...self.values()].reduce((a, b) => a + b, 0);
  for (const [key, ms] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
    console.log(`${ms.toFixed(1).padStart(9)} ms ${(100 * ms / total).toFixed(1).padStart(5)}%  ${key}`);
  }
} else {
  const count = Number(flag(argv, "nodes", 1600));
  const raw = syntheticSnapshot(count);
  const changed = syntheticSnapshot(count, { changed: 0.02 });
  const table = { byKey: new Map(), nextId: 0 };
  const first = assignStableIds(raw, table);
  formatTree(first, {});
  for (let i = 0; i < 3; i += 1) {
    const snap = assignStableIds(changed, table);
    formatTree(snap, {});
    diffTrees(first, snap, {});
  }
}
