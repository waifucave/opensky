// PHASE B: real apps on a Mac's screen. Not part of the phase A run.
//
// It launches apps (in the background), reads their windows, takes screenshots, clicks, types
// and scrolls. Run it only on a machine whose screen is yours to use, with the helper granted
// Accessibility and Screen Recording, after reading bench/PLAN-B.md.
//
//   node bench/phase-b.mjs --phase-b --socket <helper.sock> --helper-app <OpenSky Helper.app> \
//        [--apps calculator,textedit,finder,safari] [--n 10] [--fixtures <dir>]
//   node bench/phase-b.mjs --dry-run      # the same steps on the memory double, touches nothing
//
// Each app: the tree walk and the window screenshot timed separately, then click, typing a
// line, scroll, and the 10-step task. Every row is split into (a) JS, transport, (b) the
// helper's own work and (c) waiting on macOS and the app, from the helper's OPENSKY_TIMING
// replies. Start the helper yourself first, so the flag reaches it:
//   open -g -j -n -a <OpenSky Helper.app> --env OPENSKY_TIMING=1 --args --socket <sock> --idle-exit 600
// (if the harness has to start it, the product launcher passes no environment and the split
// rows are left out).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHarness } from "./harness.mjs";
import { createRun, flag, helperSplit, refuseIfBusy, workDir } from "./lib.mjs";
import { TASK_APPS, tenStepCells } from "./tasks.mjs";

const argv = process.argv.slice(2);
const dryRun = flag(argv, "dry-run", false) === true;
const armed = flag(argv, "phase-b", false) === true;
if (!dryRun && !armed) {
  console.error("Phase B drives real apps on this Mac's screen. Pass --phase-b to run it, or --dry-run for the memory double.");
  process.exit(2);
}
refuseIfBusy();
const N = Number(flag(argv, "n", dryRun ? 3 : 10));
const wanted = String(flag(argv, "apps", "calculator,textedit,finder,safari")).split(",").filter(Boolean);
const fixtures = path.resolve(String(flag(argv, "fixtures", workDir())));
const startedHere = new Map();
const run = createRun(dryRun ? "phase-b-dry" : "phase-b", { N, apps: wanted, dryRun });

/** 3,000 empty files for Finder, and a ~10,000-element local HTML page for Safari. */
export function makeFixtures(dir) {
  const many = path.join(dir, "many");
  mkdirSync(many, { recursive: true });
  for (let i = 0; i < 3000; i += 1) {
    const file = path.join(many, `file-${String(i).padStart(4, "0")}.txt`);
    if (!existsSync(file)) writeFileSync(file, "");
  }
  const rows = [];
  for (let i = 0; i < 2000; i += 1) {
    rows.push(`<tr><td>${i}</td><td><a href="#r${i}">row ${i}</a></td><td><button>go ${i}</button></td><td><input value="v${i}"></td></tr>`);
  }
  writeFileSync(path.join(dir, "opensky-bench.txt"), "OPENSKY BENCH DOCUMENT\n" + "a line of text\n".repeat(80));
  const page = path.join(dir, "big.html");
  writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"><title>OpenSky big page</title></head><body><h1>OpenSky big page</h1><p>About 10,000 elements, local, no network.</p><table>${rows.join("")}</table></body></html>\n`);
  return { many, page, note: path.join(dir, "opensky-bench.txt") };
}

/** Running apps with pids, from the helper (list_apps runningOnly). */
async function runningApps(backend) {
  try {
    return await backend.listApps({ all: false });
  } catch {
    return [];
  }
}

function openInBackground(args) {
  // `open -g` does not bring the app forward.
  const result = spawnSync("/usr/bin/open", ["-g", ...args], { stdio: "ignore" });
  if (result.status !== 0) throw new Error(`open ${args.join(" ")} failed`);
}

const SAMPLES = (name) => ({ name, total: [], js: [], transport: [], own: [], ax: [], wait: [], capture: [], requests: 0 });

function add(acc, result) {
  acc.total.push(result.ms);
  acc.js.push(result.jsMs);
  if (result.records.length) {
    const split = helperSplit(result.records);
    acc.transport.push(split.transportMs);
    acc.own.push(split.helperOwnMs);
    acc.ax.push(split.axMs);
    acc.wait.push(split.waitMs);
    acc.capture.push(split.captureMs);
    if (split.overlapped) acc.overlapped = true;
  }
  acc.requests = result.calls.length;
}

function report(prefix, acc) {
  run.row(`${prefix} ${acc.name} · total`, acc.total, { requests: acc.requests });
  run.row(`${prefix} ${acc.name} · (a) JS`, acc.js);
  if (acc.transport.length) {
    run.row(`${prefix} ${acc.name} · transport`, acc.transport);
    run.row(`${prefix} ${acc.name} · (b) helper own work`, acc.own);
    run.row(`${prefix} ${acc.name} · (c) accessibility calls`, acc.ax);
    run.row(`${prefix} ${acc.name} · (c) fixed waits and polls`, acc.wait);
    run.row(`${prefix} ${acc.name} · (c) capture`, acc.capture, acc.overlapped ? { note: "a request overlapped another: split not exact" } : {});
  }
}

async function measureApp(h, key) {
  const config = dryRun ? { ...TASK_APPS.memory } : { ...TASK_APPS[key], window: key === "calculator" ? "Calculator" : TASK_APPS[key].window };
  const prefix = `[${key}${dryRun ? " dry" : ""}]`;
  const must = async (code) => {
    const result = await h.js(code);
    if (result.isError) throw new Error(`${prefix} ${code}: ${result.text.slice(0, 300)}`);
    return result;
  };
  await h.reset();
  await must(`const app = await cua.getApp(${JSON.stringify(config.app)})\n${"function pick(text, source) { if (!source) return null; const re = new RegExp(source, \"m\"); const line = String(text).split(\"\\n\").find((row) => re.test(row)); return line ? Number(line.trim().split(\" \")[0]) : null; }"}`);
  if (!dryRun) {
    // Act only on the window opened for this run, and only in apps this run started (Finder
    // excepted: it always runs; only its window for our folder is clicked and scrolled, never typed into).
    const head = (await must("nodeRepl.write((await app.getAXState({ disableDiffing: true, emit: false })).split(\"\\n\")[0])")).text;
    const ours = head.includes(`Window: ${JSON.stringify(config.window)}`);
    // Finder and Safari may already run: our own window (a folder, a page) is acted on, never typed into.
    const started = key === "finder" || key === "safari" || startedHere.has(key);
    if (!ours || !started) {
      run.note(`${prefix} skipped`, `window ours=${ours} (read: ${head.slice(0, 120)}), started by this run=${started}`);
      return;
    }
    const win = [...h.sky.trees.values()].at(-1)?.window;
    if (win?.width && win?.height) config.point = [Math.floor(win.width / 2), Math.floor(win.height / 2)];
  }
  const tree = SAMPLES("tree walk (getAXState full, no picture)");
  const shot = SAMPLES("window screenshot (getScreenshot)");
  const click = SAMPLES("click");
  const type = SAMPLES("type a line");
  const scroll = SAMPLES("scroll down one page");
  for (let i = 0; i < N; i += 1) {
    add(tree, await must("const full = await app.getAXState({ disableDiffing: true, emit: false })\nnodeRepl.write(String(full.length))"));
    add(shot, await must("await app.getScreenshot({ emit: false })"));
    add(click, await must(`await app.click(pick(full, ${JSON.stringify(config.text)}) ?? pick(full, ${JSON.stringify(config.button)}) ?? ${JSON.stringify(config.point ?? [10, 10])})`));
    if (config.line != null) add(type, await must(`await app.typeText(${JSON.stringify(config.line)})`));
    add(scroll, await must(`await app.scroll(pick(full, ${JSON.stringify(config.scroll)}) ?? ${JSON.stringify(config.point ?? [40, 40])}, "down", 1)`));
  }
  for (const acc of [tree, shot, click, type, scroll]) if (acc.total.length) report(prefix, acc);
  const task = SAMPLES("10-step task (10 cells)");
  for (let i = 0; i < Math.min(N, 5); i += 1) {
    await h.reset();
    let sum = 0;
    let js = 0;
    const records = [];
    let calls = 0;
    for (const [, code] of tenStepCells(config)) {
      const result = await must(code);
      sum += result.ms;
      js += result.jsMs;
      records.push(...result.records);
      calls += result.calls.length;
    }
    add(task, { ms: sum, jsMs: js, records, calls: { length: calls } });
  }
  report(prefix, task);
}

let h;
if (dryRun) {
  h = await createHarness({ backend: "memory-mac" });
} else {
  const socket = flag(argv, "socket", null);
  const helperApp = flag(argv, "helper-app", null);
  if (!socket) {
    console.error("--socket <path> is required for phase B");
    process.exit(2);
  }
  const { many, page, note } = makeFixtures(fixtures);
  h = await createHarness({ backend: "helper", socket, app: helperApp });
  const before = await runningApps(h.backend);
  const bundles = { calculator: "com.apple.calculator", textedit: "com.apple.TextEdit", safari: "com.apple.Safari" };
  for (const [key, bundle] of Object.entries(bundles)) {
    if (wanted.includes(key) && !before.some((app) => app.id === bundle)) startedHere.set(key, bundle);
  }
  run.note("apps started by this run", [...startedHere.values()]);
  if (wanted.includes("finder")) openInBackground([many]);
  if (wanted.includes("textedit") && startedHere.has("textedit")) openInBackground(["-b", "com.apple.TextEdit", note]);
  if (wanted.includes("calculator") && startedHere.has("calculator")) openInBackground(["-b", "com.apple.calculator"]);
  if (wanted.includes("safari")) openInBackground(["-b", "com.apple.Safari", page]);
  await new Promise((resolve) => setTimeout(resolve, 3000));
}
for (const key of wanted) {
  if (!TASK_APPS[key]) throw new Error(`unknown app ${key}`);
  await measureApp(h, key);
  if (dryRun) break;
}
if (!dryRun) {
  // Quit only the apps this run started, by exact pid.
  const after = await runningApps(h.backend);
  for (const [key, bundle] of startedHere) {
    const pid = after.find((app) => app.id === bundle)?.pid;
    if (pid) {
      try { process.kill(pid, "SIGTERM"); run.note(`quit ${key}`, pid); } catch {}
    }
  }
}
await h.close();
run.save();
process.exit(0);
