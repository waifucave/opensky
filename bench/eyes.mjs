// How long the Mac's helper takes to see that something is there, to picture a window it can't see all of, and to put text in: two builds of it in turn, on the same
// windows, each on its own copy of the source. It opens windows, so a GitHub runner only.
//   node bench/eyes.mjs --base <source>=<helper binary> --head <source>=<helper binary> --out <folder> [--n 30] [--only launch,loading,page,forward,paste,picture,strip] (and, by name alone, browser and probe)
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { flag, stats } from "./lib.mjs";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") { console.error("eyes: it opens windows and presses: a GitHub-hosted runner only"); process.exit(2); }
const argv = process.argv.slice(2), N = Number(flag(argv, "n", 30)), out = path.resolve(flag(argv, "out")), here = path.join(import.meta.dirname, "eyes");
const only = flag(argv, "only"), wanted = (name) => !only || only.split(",").includes(name);
mkdirSync(out, { recursive: true });
const file = (...name) => path.join(out, ...name), pause = (ms) => new Promise((done) => setTimeout(done, ms));
const wall = () => performance.timeOrigin + performance.now();
const until = async (test, ms = 5000) => { const end = Date.now() + ms; for (;;) { const got = await test(); if (got || Date.now() > end) return got; await pause(5); } };
const pids = (name) => { try { return execFileSync("pgrep", ["-x", name], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number); } catch { return []; } };
const ended = async (name) => { for (const pid of pids(name)) { try { process.kill(pid, "SIGKILL"); } catch {} } await until(() => !pids(name).length); await pause(250); };

execFileSync("swiftc", ["-O", path.join(here, "app.swift"), "-o", file("Eyes")], { stdio: "inherit" });
execFileSync("swiftc", ["-O", path.join(here, "picture.swift"), "-o", file("picture")], { stdio: "inherit" });
function bundle(name, id) {
  const root = file(`${name}.app`);
  mkdirSync(path.join(root, "Contents", "MacOS"), { recursive: true });
  copyFileSync(file("Eyes"), path.join(root, "Contents", "MacOS", name));
  writeFileSync(path.join(root, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>${name}</string><key>CFBundlePackageType</key><string>APPL</string><key>LSMinimumSystemVersion</key><string>14.0</string><key>NSPrincipalClass</key><string>NSApplication</string><key>NSHighResolutionCapable</key><true/></dict></plist>`);
  execFileSync("codesign", ["-s", "-", "-f", root], { stdio: "ignore" });
  return root;
}
const eyes = bundle("EyesApp", "com.waifucave.opensky.eyes"), web = bundle("EyesWeb", "com.waifucave.opensky.eyes.webkit");
writeFileSync(file("page.html"), `<!doctype html><title>Eyes</title><h1>A page</h1>${Array.from({ length: 40 }, (_, i) => `<p>Line ${i} of the page</p>`).join("")}`);

const sides = [];
for (const name of ["base", "head"]) {
  const [root, binary] = flag(argv, name).split("=").map((one) => path.resolve(one));
  const from = (rest) => import(pathToFileURL(path.join(root, rest)).href);
  const { createMacosBackend } = await from("src/backends/macos.mjs"), { Sky } = await from("src/sky.mjs");
  const replies = [], backend = createMacosBackend({ binary, onReply: (one) => replies.push(one) });
  sides.push({ name, backend, replies, sky: new Sky(backend, { captureRoot: file("shots") }), rows: new Map() });
}
console.log("eyes: permissions", JSON.stringify(await sides[0].backend.doctor()), "macOS", execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim());
const apart = {}, problems = [];
const keep = (side, what, value, unit = "ms") => { if (!side.rows.has(what)) side.rows.set(what, { unit, values: [] }); side.rows.get(what).values.push(value); };
const note = (what, value) => { apart[what] = value; console.log(`eyes: ${what} ${JSON.stringify(value)}`); };
const wrong = (what) => { problems.push(what); console.log(`eyes: NOT ${what}`); };
/** Both builds in turn, each first every other time. */
async function pairs(n, run) { for (let i = 0; i < n; i += 1) for (const side of i % 2 ? [sides[1], sides[0]] : sides) { side.replies.length = 0; await run(side, i); } }
const waits = (side, cmd) => side.replies.filter((one) => one.cmd === cmd).reduce((sum, one) => sum + (one.timing?.waitMs ?? 0), 0);

const log = file("eyes.jsonl"), logged = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((one) => JSON.parse(one)) : []);
/** Opens the app through the driver and tells how long after it was ready the driver said so. */
async function opened(side, what, app, name, plan, ready) {
  rmSync(log, { force: true });
  writeFileSync(file("eyes.json"), JSON.stringify(plan));
  const from = wall();
  await side.backend.ensureApp(app);
  const at = wall();
  const there = logged().find((one) => one.ready === ready);
  if (!there) wrong(`${what}, ${side.name}: the driver answered before the app was ready`);
  else keep(side, `${what}: answered after it was ready`, at - there.at);
  keep(side, `${what}: whole`, at - from);
  keep(side, `${what}: of it waiting`, waits(side, "ensure_app"));
  if (plan.web) {
    const { nodes } = await side.backend.tree({ id: app });
    keep(side, `${what}: all its lines are in the list then`, nodes.filter((one) => /^Line \d+ of the page$/.test(String(one.value ?? one.name ?? ""))).length === 40 ? 1 : 0, "share");
  }
  await ended(name);
}
if (wanted("launch")) await pairs(N, (side, i) => opened(side, "an app opens", eyes, "EyesApp", { window: (i * 37) % 300 }, "window"));
if (wanted("loading")) await pairs(N, (side, i) => opened(side, "an app opens and loads", eyes, "EyesApp", { window: 30, loading: 200 + ((i * 53) % 400), word: i % 4 > 1 }, "content"));
if (wanted("page")) await pairs(Math.ceil(N * 0.7), (side, i) => opened(side, "an app opens with a page", web, "EyesWeb", { window: 30, web: true, loading: 150 + ((i * 53) % 400) }, "page"));

function start(...args) {
  const child = spawn(path.join(args[0] === "cover" ? web : eyes, "Contents", "MacOS", args[0] === "cover" ? "EyesWeb" : "EyesApp"), ["stdin", ...args], { stdio: ["pipe", "pipe", "inherit"] }), rows = [];
  createInterface({ input: child.stdout }).on("line", (line) => rows.push(JSON.parse(line)));
  return { child, rows, async tell(line) { const from = rows.length; child.stdin.write(`${line}\n`); return until(() => rows.slice(from).find((one) => one.did === line.split(" ")[0])); } };
}
const target = start("target");
await until(() => target.rows.some((one) => one.ready));
await pause(1200);
const appOf = async (side) => { for (const key of ["resolvedApp"]) side.sky[key] = null; return side.backend.ensureApp("com.waifucave.opensky.eyes"); };

const over = start("cover", "stdin");
await until(() => over.rows.some((one) => one.ready));
await pause(1200);
const number = target.rows.find((one) => one.window).window;
if (wanted("forward")) await pairs(Math.ceil(N / 2), async (side) => {
  await over.tell("front"); await pause(1100);
  const app = await appOf(side), what = "a covered window is brought forward", from = wall();
  const before = target.rows.length, said = await side.backend.screenWindow({ app, id: number, front: true }), at = wall(), front = target.rows.slice(before).find((one) => one.front);
  keep(side, `${what}: whole`, at - from);
  if (front) keep(side, `${what}: answered after it was active`, at - front.at);
  keep(side, `${what}: of it waiting`, waits(side, "screen_window"));
  keep(side, `${what}: in front then`, said.now?.front && !said.now.above.some((one) => one.app?.id.includes("eyes.webkit")) ? 1 : 0, "share");
});

if (wanted("paste")) for (const field of ["plain", "line", "drawn"]) await pairs(Math.ceil(N / 3), async (side, i) => {
  const words = `words ${i} of ${side.name}`, what = `in foreground mode, a paste of plain text into ${{ plain: "a text area", line: "a field", drawn: "an editor that takes only a paste" }[field]}`;
  await target.tell("front");
  await target.tell(`focus ${field}`);
  await target.tell("copy what the person copied");
  await pause(1100);
  const before = (await target.tell("state")).board, from = wall();
  let said = null;
  try { said = await side.sky.screen_input(await side.sky.screenAct("paste", { text: words, format: "text" })); } catch (error) { said = error.message; }
  keep(side, `${what}: whole`, wall() - from);
  const after = await target.tell("state");
  keep(side, `${what}: times the clipboard was changed`, after.board - before, "times");
  keep(side, `${what}: there`, after.fields[field] === words ? 1 : 0, "share");
  if (i === 0) note(`${what}, ${side.name}`, { said, fields: after.fields });
});
if (wanted("paste")) for (const field of ["plain", "line", "drawn"]) {
  await pairs(Math.ceil(N * 0.7), async (side, i) => {
    const words = `words ${i} of ${side.name}`, what = `a paste of plain text into ${{ plain: "a text area", line: "a field", drawn: "an editor that takes only a paste" }[field]}`;
    await target.tell(`focus ${field}`);
    await target.tell("copy what the person copied");
    await over.tell("front");
    await pause(60);
    const app = await appOf(side), before = (await target.tell("state")).board, from = wall();
    let said = null;
    try { said = await side.sky.paste({ app: app.id, text: words, format: "text" }); } catch (error) { said = error.message; }
    keep(side, `${what}: whole`, wall() - from);
    const after = await target.tell("state");
    keep(side, `${what}: times the clipboard was changed`, after.board - before, "times");
    keep(side, `${what}: there`, after.fields[field] === words ? 1 : 0, "share");
    if (i === 0) note(`${what}, ${side.name}`, { said, fields: after.fields });
  });
}

const colors = [[250, 20, 20], [20, 200, 20], [20, 20, 250], [240, 200, 10], [10, 200, 220]];
/** The colour low in the middle of a picture file, where the window shows nothing but its ground. */
const colorOf = (from) => JSON.parse(execFileSync(file("color"), [from], { encoding: "utf8" }));
writeFileSync(file("color.swift"), `import AppKit
let image = NSBitmapImageRep(data: try! Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))!
let c = image.colorAt(x: image.pixelsWide / 2, y: image.pixelsHigh * 3 / 4)!.usingColorSpace(.sRGB)!
print([c.redComponent, c.greenComponent, c.blueComponent].map { Int($0 * 255) })
`);
execFileSync("swiftc", [file("color.swift"), "-o", file("color")]);
const near = (a, b) => a.every((value, i) => Math.abs(value - b[i]) < 70);
if (wanted("picture")) for (const state of ["covered", "minimized", "hidden", "elsewhere"]) {
  await target.tell("unhide"); await target.tell("restore"); await pause(1000);
  if (state === "minimized") await target.tell("minimize");
  if (state === "hidden") await target.tell("hide");
  await over.tell("front");
  if (state === "elsewhere") await over.tell("full");
  await pause(state === "elsewhere" ? 3000 : 1500);
  await pairs(state === "covered" ? N : 2, async (side, i) => {
    const app = await appOf(side), color = colors[(i * 2 + sides.indexOf(side)) % colors.length], what = `a picture of a ${state} window`;
    await target.tell(`paint ${color}`);
    await pause(120);
    side.replies.length = 0;
    const shot = file(`${state}-${side.name}-${i}.jpeg`), from = wall();
    const got = await side.backend.screenshot({ app, path: shot, restore: false }).catch((error) => ({ error: error.message }));
    keep(side, `${what}: whole`, wall() - from);
    if (i === 0) note(`${what}, ${side.name}`, { ...got, windowRef: undefined });
    const shows = got.fileWritten ? colorOf(shot) : null, now = shows ? near(shows, color) : null;
    keep(side, `${what}: shows what is there now`, now ? 1 : 0, "share");
    keep(side, `${what}: said to be old, or why there is none`, got.old || (got.error && !/Timed out/.test(got.error)) ? 1 : 0, "share");
  });
  if (state === "elsewhere") { await over.tell("full"); await pause(3000); }
}
if (wanted("picture")) await pairs(4, async (side, i) => {
  const color = colors[(i * 2 + sides.indexOf(side)) % colors.length], what = "a picture that brings a minimized window back";
  await target.tell("minimize"); await over.tell("front"); await pause(1500);
  await target.tell(`paint ${color}`);
  const app = await appOf(side), shot = file(`back-${side.name}-${i}.jpeg`), from = wall();
  const got = await side.backend.screenshot({ app, path: shot }).catch((error) => ({ error: error.message }));
  keep(side, `${what}: whole`, wall() - from);
  keep(side, `${what}: shows what is there now`, got.fileWritten && near(colorOf(shot), color) ? 1 : 0, "share");
  keep(side, `${what}: said to be old, or why there is none`, got.old || got.error ? 1 : 0, "share");
  if (i === 0) note(`${what}, ${side.name}`, { ...got, windowRef: undefined });
  await target.tell("restore"); await pause(1000);
});
// A browser may stop to draw a page nobody can see: what a picture of one shows whose colour goes by the clock.
if (only?.split(",").includes("browser") && existsSync("/Applications/Google Chrome.app")) {
  writeFileSync(file("clock.html"), `<!doctype html><title>Clock</title><body><script>const colors = ${JSON.stringify(colors)}; const tick = () => { document.body.style.background = "rgb(" + colors[Math.floor(Date.now() / 1000) % 5] + ")"; requestAnimationFrame(tick); }; tick();</script>`);
  const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [`--user-data-dir=${file("chrome")}`, "--no-first-run", "--no-default-browser-check", "--window-position=170,150", "--window-size=600,420", `file://${file("clock.html")}`], { stdio: "ignore" });
  await pause(9000);
  for (const where of ["in front", "covered"]) {
    if (where === "covered") { await over.tell("front"); await pause(6000); }
    for (let i = 0; i < 8; i += 1) {
      const shot = file(`chrome-${where}-${i}.jpeg`), app = await sides[1].backend.ensureApp("com.google.Chrome");
      const second = Math.floor(Date.now() / 1000) % 5, got = await sides[1].backend.screenshot({ app, path: shot, restore: false }).catch((error) => ({ error: error.message }));
      const shows = got.fileWritten ? colors.findIndex((one) => near(colorOf(shot), one)) : got.error;
      console.log(`eyes: Chrome ${where}: the clock is at ${second} to ${Math.floor(Date.now() / 1000) % 5}, the picture shows ${shows}`);
      await pause(1300);
    }
  }
  chrome.kill();
}
if (only?.split(",").includes("probe")) for (const state of ["covered", "minimized", "hidden"]) {
  await target.tell("unhide"); await target.tell("restore"); await pause(1000);
  await over.tell("front"); await pause(400);
  if (state === "minimized") await target.tell("minimize");
  if (state === "hidden") await target.tell("hide");
  await pause(1200);
  const color = state === "covered" ? [20, 200, 20] : state === "minimized" ? [20, 20, 250] : [250, 20, 20];
  await target.tell(`paint ${color}`);
  await pause(300);
  const now = await target.tell("state");
  const rows = execFileSync(file("picture"), [number, 640, 452, state === "covered" ? 12 : 3].map(String), { encoding: "utf8", timeout: 60_000 }).split("\n").filter(Boolean).map((one) => JSON.parse(one));
  console.log(`eyes: probe of a ${state} window, painted ${color}, its app says visible ${now.visible}, minimized ${now.minimized}`);
  for (const way of ["list", "shot", "stream"]) {
    const of = rows.filter((one) => one.way === way);
    console.log(`eyes:   ${way}`, JSON.stringify({ ms: stats(of.map((one) => one.ms).filter(Number.isFinite)), next: way === "stream" ? stats(of.map((one) => one.next).filter(Number.isFinite)) : undefined, last: of.at(-1) }));
  }
}
await target.tell("unhide"); await target.tell("restore"); await pause(800);

if (wanted("strip")) {
  // Once read, both windows share a stage; Stage Manager turned off and on puts each on its own again.
  const set = (on) => execFileSync("defaults", ["write", "com.apple.WindowManager", "GloballyEnabled", "-bool", String(on)]);
  await pairs(Math.ceil(N / 2), async (side) => {
    set(false); await pause(700);
    set(true); await pause(1500);
    await target.tell("front"); await pause(900);
    await over.tell("front"); await pause(1300);
    await appOf(side);
    side.replies.length = 0;
    const from = wall();
    await side.sky.get_app_state({ app: "com.waifucave.opensky.eyes", capture: false });
    const whole = wall() - from, back = side.replies.some((one) => one.cmd === "unminimize" && one.ms > 15);
    keep(side, "a window on the strip is read: came back from there", back ? 1 : 0, "share");
    if (back) { keep(side, "a window on the strip is read: whole", whole); keep(side, "a window on the strip is read: of it for pictures", side.replies.reduce((sum, one) => sum + (one.timing?.captureMs ?? 0), 0)); }
    await pause(300);
  });
  set(false);
  await pause(2000);
}

const p95 = (values) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(0.95 * values.length) - 1)];
const shown = (values, unit) => (!values?.length ? "-" : unit === "ms" ? `${stats(values).median.toFixed(1)} / ${p95(values).toFixed(1)}` : (values.reduce((a, b) => a + b, 0) / values.length).toFixed(2));
const table = ["| What | N | before | after |", "|---|---:|---:|---:|"];
for (const [what, { unit, values }] of sides[0].rows) table.push(`| ${what} (${unit === "ms" ? "ms, median / 95th" : `${unit}, mean`}) | ${values.length} | ${shown(values, unit)} | ${shown(sides[1].rows.get(what)?.values, unit)} |`);
console.log(table.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${table.join("\n")}\n`, { flag: "a" });
writeFileSync(file("eyes-results.json"), JSON.stringify({ apart, problems, rows: Object.fromEntries(sides.map((side) => [side.name, Object.fromEntries(side.rows)])) }, null, 1));
for (const one of [target, over]) one.child.kill();
for (const side of sides) await side.backend.close();
process.exit(problems.length ? 1 : 0);
