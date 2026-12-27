// Tree cost in Node: JSON parse and serialize of a tree reply as the helper sends it, a reply
// line through a real Unix socket and readline, and the renderer (assignStableIds, formatTree,
// diffTrees) for the trees in test/trees and synthetic trees of 500, 1,600 (the helper's cap),
// 5,000 and 20,000 nodes.
//   node bench/trees.mjs [--n 30]
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { assignStableIds, diffTrees, formatTree, renderTreeRead } from "../src/tree.mjs";
import { createRun, flag, now, repoRoot, sample } from "./lib.mjs";
import { syntheticSnapshot } from "./synthetic.mjs";

const argv = process.argv.slice(2);
const N = Number(flag(argv, "n", 30));
const SIZES = String(flag(argv, "sizes", "500,1600,5000,20000")).split(",").map(Number);
const run = createRun("trees", { N, SIZES });

function fixtureSnapshots() {
  const dir = path.join(repoRoot, "test/trees");
  const out = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".json")).sort()) {
    const fixture = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
    if (!Array.isArray(fixture.nodes)) continue;
    out.push({
      id: fixture.id,
      snapshot: {
        appName: fixture.appName,
        windowTitle: fixture.windowTitle,
        window: fixture.window ?? { width: 800, height: 600 },
        focusedIndex: fixture.focusedDriverIndex ?? fixture.focusedIndex,
        nodes: fixture.nodes,
      },
    });
  }
  return out;
}

const newTable = () => ({ byKey: new Map(), nextId: 0 });

// The renderer grows faster than linearly, so the big trees get fewer samples and no warm-up:
// N up to 1,600 nodes, 3 at 5,000, 1 at 20,000.
const samplesFor = (count) => (count <= 1600 ? N : count <= 5000 ? 3 : 1);

async function renderRows(label, raw, rawChanged, count) {
  const extra = { nodes: count };
  const n = samplesFor(count);
  const warm = (w) => (count > 1600 ? 0 : w);
  const assign = await sample(n, () => assignStableIds(raw, newTable()), { warmup: warm(2) });
  run.row(`${label} assignStableIds (fresh)`, assign, { ...extra, msPerNode: assign[0] / count });
  const table = newTable();
  const first = assignStableIds(raw, table);
  const format = await sample(n, () => formatTree(first, {}), { warmup: warm(2) });
  run.row(`${label} formatTree`, format, extra);
  const text = formatTree(first, {});
  run.note(`${label} rendered chars`, text.length);
  if (rawChanged) {
    const reassign = await sample(n, () => assignStableIds(rawChanged, table), { warmup: warm(1) });
    run.row(`${label} assignStableIds (second read, known ids)`, reassign, extra);
    const second = assignStableIds(rawChanged, table);
    const diff = await sample(n, () => diffTrees(first, second, {}), { warmup: warm(2) });
    run.row(`${label} diffTrees (2% values changed)`, diff, extra);
    // Include the full-text comparison and the same line reuse as sky.get_app_state.
    const previous = { snapshot: first, fullText: text, read: true };
    const whole = await sample(n, () => {
      const snap = assignStableIds(rawChanged, table);
      renderTreeRead(previous, snap);
    }, { warmup: warm(1) });
    run.row(`${label} sky read after an action (assign+format+diff)`, whole, { ...extra, msPerNode: whole.sort((a, b) => a - b)[Math.floor(whole.length / 2)] / count });
  }
}

// The trees in test/trees.
for (const { id, snapshot } of fixtureSnapshots()) {
  await renderRows(`fixture ${id}`, snapshot, null, snapshot.nodes.length);
}

// Synthetic trees, as the helper would send them.
for (const count of SIZES) {
  const raw = syntheticSnapshot(count);
  const rawChanged = syntheticSnapshot(count, { changed: 0.02 });
  const line = JSON.stringify({ id: 7, ok: true, result: { snapshot: raw } });
  run.note(`synthetic ${count} reply line bytes`, line.length);
  run.row(`synthetic ${count} JSON.parse of the reply line`, await sample(N, () => JSON.parse(line), { warmup: 2 }), { nodes: count, bytes: line.length });
  run.row(`synthetic ${count} JSON.stringify of the snapshot`, await sample(N, () => JSON.stringify(raw), { warmup: 2 }), { nodes: count });
  await renderRows(`synthetic ${count}`, raw, rawChanged, count);
}

// One reply line through a Unix socket and readline, as SocketClient reads it.
async function socketTransfer(line, n) {
  const dir = mkdtempSync(path.join(tmpdir(), "spd-"));
  const sock = path.join(dir, "t.sock");
  const server = net.createServer((socket) => {
    readline.createInterface({ input: socket }).on("line", () => socket.write(`${line}\n`));
  });
  await new Promise((resolve) => server.listen(sock, resolve));
  const client = net.createConnection(sock);
  await new Promise((resolve) => client.once("connect", resolve));
  const lines = readline.createInterface({ input: client });
  let waiting = null;
  lines.on("line", (got) => { const done = waiting; waiting = null; done(got); });
  const samples = [];
  for (let i = 0; i < n + 2; i += 1) {
    const started = now();
    const got = await new Promise((resolve) => { waiting = resolve; client.write("{}\n"); });
    JSON.parse(got);
    if (i >= 2) samples.push(now() - started);
  }
  client.destroy();
  server.close();
  rmSync(dir, { recursive: true, force: true });
  return samples;
}

for (const count of SIZES) {
  const line = JSON.stringify({ id: 7, ok: true, result: { snapshot: syntheticSnapshot(count) } });
  run.row(`synthetic ${count} reply over a Unix socket + readline + parse`, await socketTransfer(line, N), { nodes: count, bytes: line.length });
}
run.row("ping-sized reply over a Unix socket + readline + parse", await socketTransfer(JSON.stringify({ id: 1, ok: true, result: { platform: "macos", accessibility: false, screenRecording: false } }), 300));
run.save();
