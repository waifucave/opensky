// The script round trip on the memory backend, MOSS mode.
//
// Part 1, spawned: `<runtime> src/cli.mjs repl --backend memory` with OPENSKY_HOST=moss, spoken
// to over stdio like an MCP client: spawn → initialize, the first js call (cold kernel, with
// the guide), warm cells, js_reset, and the first call after a reset.
// Part 2, in process (bench/harness.mjs): the same server, with every backend call counted
// and timed, so each cell splits into the JS layer and the backend. The backend is the memory
// double posing as macOS, so the counts are the requests a Mac's helper would get.
//
//   node bench/mcp.mjs [--runtime-bin <node|bun path>] [--jpeg <1080p.jpeg>] [--n 30]
// The in-process part runs under the runtime that runs this file.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createHarness } from "./harness.mjs";
import { createRun, flag, now, repoRoot } from "./lib.mjs";
import { TASK_APPS, tenStepCells, tenStepOneCell } from "./tasks.mjs";

const argv = process.argv.slice(2);
const N = Number(flag(argv, "n", 30));
const runtimeBin = String(flag(argv, "runtime-bin", process.execPath));
const jpeg = flag(argv, "jpeg", null);
const run = createRun("mcp", { N, runtimeBin, jpeg });

// ---------- Part 1: the spawned server ----------

function spawnServer() {
  const child = spawn(runtimeBin, [path.join(repoRoot, "src/cli.mjs"), "repl", "--backend", "memory"], {
    env: { ...process.env, OPENSKY_HOST: "moss", OPENSKY_HELPER_SOCKET: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  const waiting = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const done = waiting.get(message.id);
      if (done) { waiting.delete(message.id); done(message); }
    }
  });
  child.stderr.on("data", () => {});
  let seq = 0;
  const request = (method, params) => {
    const id = ++seq;
    return new Promise((resolve) => {
      waiting.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };
  const timed = async (method, params) => {
    const started = now();
    const message = await request(method, params);
    if (message.error || message.result?.isError) throw new Error(JSON.stringify(message).slice(0, 400));
    return now() - started;
  };
  return {
    init: () => timed("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "0" } }),
    js: (code) => timed("tools/call", { name: "js", arguments: { code } }),
    reset: () => timed("tools/call", { name: "js_reset", arguments: {} }),
    close: () => new Promise((resolve) => { child.once("exit", resolve); child.stdin.end(); }),
  };
}

const label = path.basename(runtimeBin);
{
  const spawnInit = [];
  const firstJs = [];
  for (let i = 0; i < 5; i += 1) {
    const started = now();
    const server = spawnServer();
    await server.init();
    spawnInit.push(now() - started);
    firstJs.push(await server.js("nodeRepl.write('x')"));
    await server.close();
  }
  run.row(`[${label}] spawn → initialize reply`, spawnInit);
  run.row(`[${label}] first js after start (cold kernel + guide)`, firstJs);

  const server = spawnServer();
  await server.init();
  await server.js("nodeRepl.write('x')");
  const trivial = [];
  for (let i = 0; i < N; i += 1) trivial.push(await server.js("nodeRepl.write('x')"));
  run.row(`[${label}] warm trivial cell`, trivial);
  await server.js("const app = await cua.getApp('Notes')");
  const oneCall = [];
  for (let i = 0; i < N; i += 1) oneCall.push(await server.js("await app.getAXState({ emit: false })"));
  run.row(`[${label}] warm cell with one getAXState`, oneCall);
  const resets = [];
  const afterReset = [];
  for (let i = 0; i < 10; i += 1) {
    resets.push(await server.reset());
    afterReset.push(await server.js("nodeRepl.write('x')"));
  }
  run.row(`[${label}] js_reset itself`, resets);
  run.row(`[${label}] first js after js_reset (cold kernel + guide)`, afterReset);
  await server.close();
}

// ---------- Part 2: in process, with the backend counted ----------

const screenshotBytes = jpeg ? new Uint8Array(readFileSync(jpeg)) : null;
const h = await createHarness({ backend: "memory-mac", screenshotBytes });
const rt = `[in-process ${typeof Bun !== "undefined" ? "bun" : "node"}]`;

async function cellRows(name, code, n = N, setup = null) {
  if (setup) await h.js(setup);
  const total = [];
  const js = [];
  const backend = [];
  let calls = [];
  let image = 0;
  for (let i = 0; i < n; i += 1) {
    const result = await h.js(code);
    if (result.isError) throw new Error(`${name}: ${result.text.slice(0, 300)}`);
    total.push(result.ms);
    js.push(result.jsMs);
    backend.push(result.backendMs);
    calls = result.calls;
    image = result.imageBytes;
  }
  run.row(`${rt} ${name} · total`, total, { backendCalls: calls.length, calls });
  run.row(`${rt} ${name} · (a) JS layer`, js);
  run.row(`${rt} ${name} · backend (memory double)`, backend, { note: `${calls.length} backend calls: ${summarize(calls)}${image ? `, image base64 ${image} chars` : ""}` });
}

function summarize(calls) {
  const counts = new Map();
  for (const name of calls) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => `${name}×${count}`).join(" ");
}

await h.js("nodeRepl.write('warm')");
await cellRows("trivial cell", "nodeRepl.write('x')");
await cellRows("cua.listApps()", "await cua.listApps()");
await cellRows("getApp (open + read)", "const app = await cua.getApp('Notes')", 1);
await cellRows("getAXState (diff)", "await app.getAXState()");
await cellRows("getAXState full, emit:false", "await app.getAXState({ disableDiffing: true, emit: false })");
await cellRows("click(element)", "await app.click(1)");
await cellRows("typeText(line)", "await app.typeText('opensky speed line')");
await cellRows("pressKey(Return)", "await app.pressKey('Return')");
await cellRows("scroll(element, down)", "await app.scroll(1, 'down', 1)");
await cellRows(`getScreenshot${screenshotBytes ? ` (${screenshotBytes.length}-byte 1080p JPEG)` : " (1x1 PNG)"}`, "await app.getScreenshot()");
await cellRows("getAXStateAndScreenshot", "await app.getAXStateAndScreenshot()");

// 10 sky calls in one cell vs 10 cells of one call.
{
  const one = [];
  const ten = [];
  for (let i = 0; i < 10; i += 1) {
    one.push((await h.js("for (let i = 0; i < 10; i += 1) await app.getAXState({ emit: false })")).ms);
    let sum = 0;
    for (let k = 0; k < 10; k += 1) sum += (await h.js("await app.getAXState({ emit: false })")).ms;
    ten.push(sum);
  }
  run.row(`${rt} 10 getAXState in one cell`, one);
  run.row(`${rt} 10 cells of one getAXState (sum)`, ten);
  const oneClick = [];
  const tenClick = [];
  for (let i = 0; i < 10; i += 1) {
    oneClick.push((await h.js("for (let i = 0; i < 10; i += 1) await app.click(1)")).ms);
    let sum = 0;
    for (let k = 0; k < 10; k += 1) sum += (await h.js("await app.click(1)")).ms;
    tenClick.push(sum);
  }
  run.row(`${rt} 10 clicks in one cell`, oneClick);
  run.row(`${rt} 10 cells of one click (sum)`, tenClick);
}

// js_reset and the cold kernel, in process.
{
  const resets = [];
  const firsts = [];
  for (let i = 0; i < 10; i += 1) {
    resets.push((await h.reset()).ms);
    firsts.push((await h.js("nodeRepl.write('x')")).ms);
  }
  run.row(`${rt} js_reset`, resets);
  run.row(`${rt} first js after js_reset`, firsts);
}

// The 10-step task on the memory double: one cell per step, and all in one cell.
{
  const config = TASK_APPS.memory;
  const perStep = new Map();
  const totals = [];
  const requests = [];
  for (let i = 0; i < 10; i += 1) {
    await h.reset();
    await h.js("nodeRepl.write('warm')");
    let sum = 0;
    let count = 0;
    for (const [step, code] of tenStepCells(config)) {
      const result = await h.js(code);
      if (result.isError) throw new Error(`${step}: ${result.text.slice(0, 300)}`);
      sum += result.ms;
      count += result.calls.length;
      if (!perStep.has(step)) perStep.set(step, { ms: [], calls: result.calls });
      perStep.get(step).ms.push(result.ms);
    }
    totals.push(sum);
    requests.push(count);
  }
  for (const [step, { ms, calls }] of perStep) {
    run.row(`${rt} task10 step ${step}`, ms, { backendCalls: calls.length, note: `${calls.length} calls: ${summarize(calls)}` });
  }
  run.row(`${rt} task10 total, 10 cells`, totals, { note: `${requests[0]} backend calls` });
  const oneCell = [];
  for (let i = 0; i < 10; i += 1) {
    await h.reset();
    await h.js("nodeRepl.write('warm')");
    const result = await h.js(tenStepOneCell(config));
    if (result.isError) throw new Error(`one cell: ${result.text.slice(0, 300)}`);
    oneCell.push(result.ms);
  }
  run.row(`${rt} task10 total, one cell`, oneCell);
}

await h.close();
run.save();
process.exit(0);
