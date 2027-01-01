// How long the Mac's helper takes to see that something is there, to picture a window it can't see all of, and to put text in: two builds of it in turn, on the same
// windows, each on its own copy of the source. It opens windows, so a GitHub runner only.
//   node bench/eyes.mjs --base <source>=<helper binary> --head <source>=<helper binary> --out <folder> [--n 30] [--only launch,loading,page,paste,picture,browser,strip] (and, by name alone, probe)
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
// (The app's own clock: another one drifts from it by tens of milliseconds on a virtual Mac.)
const wall = () => Date.now();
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
const p95 = (values) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(0.95 * values.length) - 1)];
const shown = (values, unit) => (!values?.length ? "-" : unit === "ms" ? `${stats(values).median.toFixed(1)} / ${p95(values).toFixed(1)}` : (values.reduce((a, b) => a + b, 0) / values.length).toFixed(2));
function finish() {
  const table = ["| What | N | before | after |", "|---|---:|---:|---:|"];
  for (const [what, { unit, values }] of sides[0].rows) table.push(`| ${what} (${unit === "ms" ? "ms, median / 95th" : `${unit}, mean`}) | ${values.length} | ${shown(values, unit)} | ${shown(sides[1].rows.get(what)?.values, unit)} |`);
  console.log(table.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${table.join("\n")}\n`, { flag: "a" });
  writeFileSync(file("eyes-results.json"), JSON.stringify({ apart, problems, rows: Object.fromEntries(sides.map((side) => [side.name, Object.fromEntries(side.rows)])) }, null, 1));
}
const apart = {}, problems = [];
// Whatever ends it, what was measured is printed.
process.on("SIGINT", () => process.exit(1));
process.on("exit", finish);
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
  if (!there) (side.name === "head" ? wrong : console.log)(`${what}, ${side.name}: the driver answered before the app was ready`);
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
if (wanted("loading")) await pairs(N, (side, i) => opened(side, "an app opens and loads", eyes, "EyesApp", { window: 30, loading: 200 + ((i * 53) % 400) }, "content"));
if (wanted("page")) await pairs(Math.ceil(N * 0.7), (side, i) => opened(side, "an app opens with a page", web, "EyesWeb", { window: 30, web: true, loading: 150 + ((i * 53) % 400) }, "page"));

function start(...args) {
  const child = spawn(path.join(args[0] === "cover" ? web : eyes, "Contents", "MacOS", args[0] === "cover" ? "EyesWeb" : "EyesApp"), ["stdin", ...args], { stdio: ["pipe", "pipe", "inherit"] }), rows = [];
  createInterface({ input: child.stdout }).on("line", (line) => rows.push(JSON.parse(line)));
  return { child, rows, async tell(line) { const from = rows.length; child.stdin.write(`${line}\n`); return until(() => rows.slice(from).find((one) => one.did === line.split(" ")[0])); } };
}
let target = start("target");
await until(() => target.rows.some((one) => one.ready));
await pause(1200);
const appOf = async (side) => { for (const key of ["resolvedApp"]) side.sky[key] = null; return side.backend.ensureApp("com.waifucave.opensky.eyes"); };

const over = start("cover", "stdin");
await until(() => over.rows.some((one) => one.ready));
await pause(1200);
const number = target.rows.find((one) => one.window).window;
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
// A browser stops to draw a page nobody can see: what a picture of one shows whose colour goes by the clock.
for (const browser of wanted("browser") ? ["Google Chrome", "Firefox", "Safari"] : []) {
  if (browser !== "Safari" && !existsSync(`/Applications/${browser}.app`)) continue;
  writeFileSync(file("clock.html"), `<!doctype html><title>Clock</title><body><script>const colors = ${JSON.stringify(colors)}; setInterval(() => { document.body.style.background = "rgb(" + colors[Math.floor(Date.now() / 1000) % 5] + ")"; }, 50);</script>`);
  if (browser !== "Google Chrome") execFileSync("open", ["-a", browser, file("clock.html")]);
  else spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [`--user-data-dir=${file("chrome")}`, "--no-first-run", "--no-default-browser-check", "--window-position=170,150", "--window-size=600,420", `file://${file("clock.html")}`], { stdio: "ignore" });
  await pause(9000);
  for (const where of ["in front", "half covered", "covered"]) {
    const what = `a picture of a page in ${browser}, ${where}`;
    if (where !== "in front") { await over.tell(where === "covered" ? "wide" : "half"); await over.tell("front"); await pause(3500); }
    await pairs(6, async (side, i) => {
      await until(() => Date.now() % 1000 > 150 && Date.now() % 1000 < 400, 1500);
      const shot = file(`${browser.replace(" ", "")}-${where}-${side.name}-${i}.jpeg`), app = await side.backend.ensureApp(browser), from = wall();
      const clock = Math.floor(Date.now() / 1000) % 5, got = await side.backend.screenshot({ app, path: shot, restore: false }).catch((error) => ({ error: error.message }));
      keep(side, `${what}: whole`, wall() - from);
      const now = got.fileWritten && near(colorOf(shot), colors[clock]);
      if (i < 2) note(`${what}, ${side.name}`, { old: got.old, error: got.error, clock, shows: got.fileWritten ? colorOf(shot) : null });
      keep(side, `${what}: shows what is there now`, now ? 1 : 0, "share");
      keep(side, `${what}: old and not said`, got.fileWritten && !now && !got.old ? 1 : 0, "share");
      keep(side, `${what}: said that it may be old`, got.old ? 1 : 0, "share");
      await pause(700);
    });
  }
  await over.tell("small");
  for (const pid of pids(browser === "Firefox" ? "firefox" : browser)) { try { process.kill(pid); } catch {} }
  await pause(1500);
}
// How long after a picture is there its waiter goes on: the look every 4 ms of before, and the driver's own waiter of now, cut out of its source.
if (wanted("picture")) {
  const driver = readFileSync(path.join(import.meta.dirname, "..", "drivers", "macos", "SkyDriver.swift"), "utf8");
  const awaited = driver.slice(driver.indexOf("class Awaited:"), driver.indexOf("final class CapturedShot:"));
  writeFileSync(file("joined.swift"), `import Foundation
${awaited}
func now() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000 }
final class Made: Awaited, @unchecked Sendable { var at = 0.0 }
@MainActor func late(_ looks: Bool, _ turn: Int) async -> Double {
    let made = Made()
    Thread.detachNewThread { usleep(useconds_t(20_000 + turn * 370 % 9_000)); made.at = now(); made.finish() }
    if looks { while !made.done { await Task.yield(); if made.done { break }; try? await Task.sleep(nanoseconds: 4_000_000) } } else { await made.wait(3) }
    return now() - made.at
}
Task { @MainActor in
    for turn in 0..<100 { print("{\\"before\\": \\(await late(true, turn)), \\"after\\": \\(await late(false, turn))}") }
    exit(0)
}
RunLoop.main.run()
`);
  execFileSync("swiftc", ["-O", file("joined.swift"), "-o", file("joined")], { stdio: "inherit" });
  for (const line of execFileSync(file("joined"), { encoding: "utf8" }).split("\n").filter(Boolean)) {
    const one = JSON.parse(line);
    sides.forEach((side) => keep(side, "a picture is there: its waiter goes on after", one[side.name === "base" ? "before" : "after"]));
  }
}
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
    keep(side, `${what}: said that it may be old, or why there is none`, got.old || (got.error && !/Timed out/.test(got.error)) ? 1 : 0, "share");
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
  keep(side, `${what}: said that it may be old, or why there is none`, got.old || got.error ? 1 : 0, "share");
  if (i === 0) note(`${what}, ${side.name}`, { ...got, windowRef: undefined });
  await target.tell("restore"); await pause(1000);
});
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
  // A window that was read shares a stage from then on, so each time it is a new one.
  execFileSync("defaults", ["write", "com.apple.WindowManager", "GloballyEnabled", "-bool", "true"]);
  await pause(3000);
  await pairs(Math.ceil(N / 3), async (side, i) => {
    target.child.kill(); await pause(700);
    target = start("target");
    await until(() => target.rows.some((one) => one.ready));
    await pause(900);
    await target.tell("front"); await pause(900);
    await over.tell("front"); await pause(1500);
    const color = colors[(i * 2 + sides.indexOf(side)) % colors.length];
    await target.tell(`paint ${color}`);
    const app = await appOf(side);
    side.replies.length = 0;
    const from = wall();
    await side.sky.get_app_state({ app: app.id, capture: false });
    const whole = wall() - from, back = side.replies.some((one) => one.cmd === "unminimize" && one.ms > 15);
    keep(side, "a window on the strip is read: came back from there", back ? 1 : 0, "share");
    if (!back) return;
    keep(side, "a window on the strip is read: whole", whole);
    keep(side, "a window on the strip is read: of it for pictures", side.replies.reduce((sum, one) => sum + (one.timing?.captureMs ?? 0), 0));
    side.replies.length = 0;
    const shot = file(`strip-${side.name}-${i}.jpeg`), then = wall(), got = await side.backend.screenshot({ app, path: shot }).catch((error) => ({ error: error.message }));
    keep(side, "its picture right after: whole", wall() - then);
    keep(side, "both together", whole + wall() - then);
    for (const [part, of] of [["for the picture", "captureMs"], ["asking the app", "axMs"], ["its own work", "selfMs"]]) keep(side, `its picture right after: of it ${part}`, side.replies.reduce((sum, one) => sum + (one.timing?.[of] ?? 0), 0));
    keep(side, "its picture right after: shows what is there now", got.fileWritten && near(colorOf(shot), color) ? 1 : 0, "share");
    keep(side, "its picture right after: said that it may be old", got.old ? 1 : 0, "share");
  });
  execFileSync("defaults", ["write", "com.apple.WindowManager", "GloballyEnabled", "-bool", "false"]);
  await pause(2000);
}

for (const one of [target, over]) one.child.kill();
for (const side of sides) await side.backend.close();
process.exit(problems.length ? 1 : 0);
