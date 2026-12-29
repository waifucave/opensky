// Which clicks reach a window that a program draws by itself, behind another window and in front (a Mac runner; it opens windows): first bare events, sent
// two ways, then OpenSky's own clicks, and a pawn dragged in Chess. It ends red when a target that can take a click from behind did not get OpenSky's, when a click
// that changed nothing is not said to, or when the person's window noticed anything.
//   node scripts/drawn-apps/run.mjs <folder> --python <python with PySide6 and pyobjc>
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { matchedPress, selectedAfterDrag } from "./proof.mjs";
import { createDispatch } from "../../src/cua.mjs";
import { createSky } from "../../src/sky.mjs";

if (process.env.GITHUB_ACTIONS !== "true") throw new Error("this opens windows and clicks: a runner only");
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2]);
const python = process.argv[process.argv.indexOf("--python") + 1];
mkdirSync(out, { recursive: true });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const log = path.join(out, "app.jsonl"), person = path.join(out, "person.jsonl");
writeFileSync(log, "");
for (const name of ["send", "cover"]) execFileSync("swiftc", ["-o", path.join(out, name), path.join(here, `${name}.swift`)]);
const send = (...args) => { const r = spawnSync(path.join(out, "send"), args.map(String), { encoding: "utf8", timeout: 20000 }); return r.stdout.trim(); };
const lines = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const app = spawn(python, [path.join(here, "app.py"), log], { stdio: "inherit" });
const cover = spawn(path.join(out, "cover"), [person], { stdio: "inherit" });
let ready;
for (let i = 0; i < 120 && !ready; i += 1) { await pause(500); ready = lines(log).find((line) => line.ready); }
if (!ready) { app.kill(); cover.kill(); throw new Error("the drawn window did not open"); }
console.log(JSON.stringify(ready));

const table = [];
const print = (title, names, rows) => {
  const text = [`### ${title}`, "", `| ${names.join(" | ")} |`, `|${"---|".repeat(names.length)}`, ...rows.map((r) => `| ${names.map((n) => String(r[n] ?? "")).join(" | ")} |`), ""].join("\n");
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`, { flag: "a" });
  table.push({ title, rows });
};
/** Puts the person's window, or that program, in front; then what the act did to the person's window: "nothing", or each change of it. */
const place = async (where, pid) => {
  // The helper restores the cover if a background act brings the target forward
  // during the following second (keepBehind). Start a separate front trial only
  // after that period, then verify the PID and the actual press as usual.
  if (where === "front" && lines(person).at(-1)?.active) await pause(1000);
  if (where === "behind") writeFileSync(`${person}.front`, "");
  else if (pid === ready.pid) writeFileSync(`${log}.front`, "");
  else spawnSync("osascript", ["-e", `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`], { timeout: 20000 });
  const placed = () => {
    const last = lines(person).at(-1);
    return where === "behind" ? last?.active && last.key && last.pid === cover.pid : last?.pid === pid;
  };
  const end = Date.now() + 4000;
  do { await pause(50); } while (!placed() && Date.now() < end);
  if (!placed()) throw new Error(`unverified ${where} placement of pid ${pid}: ${JSON.stringify(lines(person).at(-1))}`);
  const from = lines(person).length;
  return () => lines(person).slice(from).map((l) => `${l.front}, active ${l.active}, keys ${l.key}, text ${l.text}, pointer ${l.pointer}`).join(" > ") || "nothing";
};

const wrong = [];
const names = Object.keys(ready.targets);
const clicks = [];
for (const where of ["behind", "front"]) {
  for (const way of ["screen", "inside"]) {
    const row = { Where: where, "How it was sent": way };
    const touched = [];
    for (const [name, [x, y]] of Object.entries(ready.targets)) {
      const person = await place(where, ready.pid);
      const from = lines(log).length;
      send(ready.pid, ready.window, x, y, way);
      await pause(250);
      const got = lines(log).slice(from);
      const took = got.filter((line) => line.took).map((line) => `${line.took}:${line.what}`);
      const given = matchedPress(got, where, ready.window);
      if (!given) wrong.push(`${where} ${way}: ${name} did not receive a press with the requested focus`);
      row[name] = took.includes(`${name}:click`) ? (took.some((t) => t.includes("elsewhere")) ? "yes, by its own look at the mouse: elsewhere" : "yes") : took.join(" ") || (given ? `given at ${given.x},${given.y}, not taken` : "nothing came");
      if (person() !== "nothing") touched.push(`${name}: ${person()}`);
    }
    row["The person's window"] = touched.join("; ") || "nothing";
    clicks.push(row);
  }
}
print("Clicks in a Qt Quick 6.7.2 window", ["Where", "How it was sent", ...names, "The person's window"], clicks);

// The same through OpenSky, as an agent's code has it.
const sky = await createSky({ captureRoot: path.join(out, "shots") });
const cua = createDispatch(sky, { elicit: async () => true });
const about = (await sky.list_apps()).find((one) => one.pid === ready.pid) ?? { id: "org.python.python" };
const act = (appId, method, payload = {}) => cua.dispatch("app", { appId, method, payload });
const said = (result) => (result.emits ?? []).filter((item) => item.type === "text").map((item) => item.text).join(" ");
const own = [];
for (const where of ["behind", "front"]) {
  const row = { Where: where };
  const touched = [];
  for (const [name, [x, y]] of Object.entries(ready.targets)) {
    await act(about.id, "getAXState", { emit: false });
    const person = await place(where, ready.pid);
    // The first target begins under the title bar.
    const left = ready.targets.area[0] - 210, top = ready.targets.area[1] - 40 - 28;
    const from = lines(log).length, began = Date.now();
    let words;
    try { words = said(await act(about.id, "click", { x: x - left, y: y - top })); } catch (error) { words = `error: ${error.message}`; }
    const ms = Date.now() - began;
    const end = Date.now() + 500;
    while (!lines(log).slice(from).some((line) => line.event === 2) && Date.now() < end) await pause(10);
    const received = lines(log).slice(from);
    if (!matchedPress(received, where, ready.window)) wrong.push(`${where}: ${name} had no matching Qt press: ${JSON.stringify(received)}`);
    const took = received.filter((line) => line.took).map((line) => `${line.took}:${line.what}`);
    const got = took.includes(`${name}:click`);
    row[name] = `${got ? "yes" : "no"}, ${ms} ms${words ? `, told: ${words.slice(0, 60)}…` : ""}`;
    const told = /nothing in its window changed/.test(words);
    // A press in the Qt targets shows nothing by itself, but for the one that changes its colour.
    if (["area", "tap", "drawn", "child"].includes(name) && !got) wrong.push(`${where}: ${name} did not get the click`);
    if (name === "drawn" && told) wrong.push(`${where}: the click that changed the colour is said to have changed nothing`);
    if (name === "dead" && !told) wrong.push(`${where}: a click that changed nothing is not said to`);
    if (name === "dead" && told) {
      await act(about.id, "getAXState", { emit: false });
      const again = Date.now();
      const repeated = said(await act(about.id, "click", { x: x - left, y: y - top }));
      const cost = Date.now() - again;
      console.log("Same unchanged target across a read", where, cost, "ms", repeated);
      if (repeated || cost >= 1000) wrong.push(`${where}: the same unchanged target waited again`);
    }
    const saw = person();
    if (where === "behind" && saw !== "nothing") { touched.push(`${name}: ${saw}`); wrong.push(`the person's window noticed the click on ${name}: ${saw}`); }
  }
  row["The person's window"] = touched.join("; ") || "nothing";
  own.push(row);
}
print("OpenSky's own clicks in that window", ["Where", ...names, "The person's window"], own);

// Stop while the first button is held. The native event log distinguishes another
// press from a release, even when the widget treats fast clicks as one gesture.
{
  const person = await place("behind", ready.pid);
  const [x, y] = ready.targets.drawn;
  const from = lines(log).length;
  const events = () => lines(log).slice(from).filter((line) => [1, 2].includes(line.event));
  const click = sky.backend.click({ app: about, x, y, button: "left", count: 3, duration: 5, look: false });
  const deadline = Date.now() + 3000;
  while (!events().length && Date.now() < deadline) await pause(20);
  const held = events().map((line) => line.event);
  const began = Date.now();
  await Promise.all([sky.backend.stopActs(), click]);
  await pause(200);
  const got = events().map((line) => line.event);
  console.log("Stop during triple click", { held, got, ms: Date.now() - began });
  if (held.join() !== "1" || got.join() !== "1,2" || Date.now() - began >= 2000) wrong.push("Stop did not end the held triple click after its first release");
  if (person() !== "nothing") wrong.push("the person's window noticed the interrupted click");
}

// The same window moves and then resizes, with no intervening list read.
{
  const change = async (how) => {
    const from = lines(log).length;
    writeFileSync(log + ".tmp", how);
    renameSync(log + ".tmp", log + ".geometry");
    const until = Date.now() + 3000;
    while (!lines(log).slice(from).some((line) => line.geometry === how)) {
      if (Date.now() > until) throw new Error("no reply to " + how);
      await pause(20);
    }
    await pause(200);
  };
  const person = await place("behind", ready.pid);
  await act(about.id, "getScreenshot", { emit: false });
  await change("move");
  const start = lines(log).length;
  const hit = () => act(about.id, "click", { x: 210, y: 228 });
  await hit();
  await pause(150);
  const press = lines(log).slice(start).find((row) => row.took === "drawn" && row.what === "press");
  if (!press || Math.abs(press.x - 210) > 1 || Math.abs(press.y - 40) > 1) wrong.push("missed the pictured target after a move");
  await change("resize");
  const before = lines(log).length;
  const refused = await hit().then(() => false, (error) => /look again/i.test(error.message));
  await pause(100);
  if (!refused || lines(log).slice(before).some((row) => row.event === 1)) wrong.push("stale click after a resize");
  if (person() !== "nothing") wrong.push("the person's window noticed the move test");
  console.log("Picture point after move", press, "resized window refused", refused);
  await change("restore");
}

// A slider takes the number it is set to, behind the person's window.
{
  const bundle = path.join(out, "Sliders.app", "Contents"), id = "com.waifucave.opensky.sliders";
  mkdirSync(path.join(bundle, "MacOS"), { recursive: true });
  writeFileSync(path.join(bundle, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleName</key><string>Sliders</string><key>CFBundleExecutable</key><string>Sliders</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
  execFileSync("swiftc", ["-o", path.join(bundle, "MacOS", "Sliders"), path.join(here, "slider.swift")]);
  spawnSync("open", ["-g", path.dirname(bundle)], { timeout: 30000 });
  await pause(3000);
  const person = await place("behind", ready.pid);
  const read = async () => (await sky.get_app_state({ app: id, disableDiff: true, capture: false })).text;
  const row = (text, name) => text.split("\n").find((line) => line.includes(name)) ?? "";
  try {
    const first = await read(), number = (name) => Number(/\d+/.exec(row(first, name))[0]);
    const words = said(await act(id, "setValue", { element_index: number("Volume"), value: "65" }));
    const stepped = said(await act(id, "setValue", { element_index: number("Steps"), value: "60" }));
    await pause(300);
    const after = await read();
    console.log("Sliders", { before: row(first, "Volume"), after: row(after, "Volume"), words, heard: row(after, "heard"), steps: row(after, "Steps"), stepped });
    if (!/65/.test(row(after, "Volume")) || words) wrong.push(`the slider was set to 65 and says ${row(after, "Volume")} ${words}`);
  } catch (error) { wrong.push(`the slider could not be set: ${error.message}`); }
  if (person() !== "nothing") wrong.push("the person's window noticed the slider");
  spawnSync("pkill", ["-9", "-x", "Sliders"], { timeout: 10000 });
}

// What looking costs when the window changes at once: the same click with and without it, one after the other.
const [cx, cy] = ready.targets.drawn, times = { with: [], without: [] };
await place("behind", ready.pid);
for (let n = 0; n < 24; n += 1) {
  const look = n % 2 === 0, began = performance.now();
  await sky.backend.click({ app: about, x: cx, y: cy, button: "left", count: 1, look });
  times[look ? "with" : "without"].push(performance.now() - began);
  await pause(300);
}
const middle = (all) => Math.round(all.slice(2).sort((a, b) => a - b)[5]);
print("A click that changes the window at once, ms from the driver's side (middle of ten)", ["with the look", "without"], [{ "with the look": middle(times.with), without: middle(times.without) }]);

// An ordinary app that draws for itself: Chess. A pawn dragged two squares forward from behind and in front, the same by the foreground mode's mouse, and by
// two presses in Chess's own list. Each trial has a pawn of its own that is seen on its square first, with White to move.
spawnSync("open", ["-g", "-a", "Chess"], { timeout: 60000 });
await pause(9000);
const chess = [];
const board = async () => (await sky.get_app_state({ app: "Chess", showBounds: true, disableDiff: true, capture: false })).text;
const lineOf = (list, square) => list.split("\n").find((one) => new RegExp(`[, ]${square}\\b`).test(one)) ?? "";
const boundsOf = (line) => { const n = /bounds=(-?[\d.]+),(-?[\d.]+),([\d.]+),([\d.]+)/.exec(line); if (!n) throw new Error(`no place: ${line}`); return n.slice(1).map(Number); };
for (const [where, file, how] of [["behind", "e", "attached"], ["front", "d", "attached"], ["front", "c", "the foreground mode's mouse"], ["front", "b", "two presses in its list"]]) {
  const row = { Where: where, Move: `${file}2 to ${file}4`, How: how };
  chess.push(row);
  try {
    const pid = Number(execFileSync("pgrep", ["-x", "Chess"], { encoding: "utf8" }).split("\n")[0]);
    let list = await board();
    for (let n = 0; n < 20 && !/White to Move/.test(list); n += 1) { await pause(1500); list = await board(); }
    if (!/White to Move/.test(list) || !new RegExp(`white pawn, ${file}2\\b`).test(list) || /pawn|knight|bishop|queen/.test(lineOf(list, `${file}3`) + lineOf(list, `${file}4`))) throw new Error(`the board is not as it should be to begin with: ${list.split("\n")[1] ?? ""} ${lineOf(list, `${file}2`)}`);
    // Chess counts its squares from the lower edge and then adds the title bar, whose middle is where its buttons are.
    const [, , , tall] = boundsOf(list.split("\n").find((line) => /window .*bounds/.test(line)) ?? "");
    const button = boundsOf(list.split("\n").find((line) => /full screen button/.test(line)) ?? ""), bar = 2 * button[1] + button[3];
    const spot = (square) => { const [x, y, w, h] = boundsOf(lineOf(list, square)); return [x + w / 2, tall - (y - bar) - h / 2]; };
    const [a, b] = [spot(`${file}2`), spot(`${file}4`)];
    const saw = await place(where, pid);
    let words = "";
    if (how === "attached") words = said(await act("Chess", "drag", { from_x: a[0], from_y: a[1], to_x: b[0], to_y: b[1] }));
    else if (how.startsWith("two")) for (const square of [`${file}2`, `${file}4`]) { await act("Chess", "click", { element_index: Number(/\d+/.exec(lineOf(list, square))[0]) }); await pause(500); }
    else {
      const current = (await sky.backend.screenInfo()).front;
      if (current?.pid !== pid) throw new Error("Chess lost the front");
      const { x, y } = current.window;
      await sky.backend.screenInput({ kind: "drag", app: current, x: x + a[0], y: y + a[1], toX: x + b[0], toY: y + b[1] });
    }
    const person = saw();
    await pause(2500);
    // Black may have taken it since: what counts is that it left its square.
    const later = await board(), moved = /standard window/.test(later) && !new RegExp(`white pawn, ${file}2\\b`).test(later);
    try { const shot = await sky.captureFresh("Chess"); writeFileSync(path.join(out, `chess-${file}.png`), readFileSync(fileURLToPath(shot.url))); } catch (error) { console.log(`no picture of Chess: ${error.message}`); }
    Object.assign(row, { From: a.map(Math.round).join(), To: b.map(Math.round).join(), "The pawn moved": moved ? "yes" : "no", "The agent is told": words.slice(0, 60) || "nothing", "The person's window": person });
    if (where === "behind" && person !== "nothing") wrong.push(`the person's window noticed the drag in Chess: ${person}`);
    if (how === "attached" ? !moved && !words : !moved) wrong.push(`Chess, ${where}, ${how}: the pawn did not move${how === "attached" ? ", and the agent was not told" : ""}`);
  } catch (error) { row["The pawn moved"] = `not tried: ${error.message.slice(0, 300)}`; wrong.push(`Chess, ${where}, ${how}: not tried`); }
}
print("Chess: a pawn two squares forward", ["Where", "Move", "How", "From", "To", "The pawn moved", "The agent is told", "The person's window"], chess);
spawnSync("pkill", ["-9", "-x", "Chess"], { timeout: 10000 });

// Ordinary apps with something they draw themselves: text selected by a drag in TextEdit, and a page that is one canvas, in two browsers.
const others = [];
const note = path.join(out, "note.txt");
writeFileSync(note, "alpha beta gamma delta epsilon zeta eta theta\n");
const page = path.join(out, "canvas.html");
writeFileSync(page, `<!doctype html><title>canvas 0</title><style>body{margin:0}</style><canvas id=c width=1600 height=1200></canvas><script>let n=0;const g=c.getContext("2d");const draw=()=>{g.fillStyle=n%2?"teal":"navy";g.fillRect(0,0,1600,1200)};draw();c.onclick=(e)=>{n++;document.title="canvas "+n+" at "+Date.now()+" trusted "+e.isTrusted;draw()}</script>`);
for (const [name, file] of [["TextEdit", note], ["Safari", page], ["Google Chrome", page]]) {
  console.log("Starting trials for", name);
  // Chrome by its own program: through `open` macOS first asks about it on a fresh machine.
  if (name === "Google Chrome") spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [`--user-data-dir=${path.join(out, "chrome")}`, "--no-first-run", "--no-default-browser-check", `file://${page}`], { stdio: "ignore" }).on("error", (error) => console.log(error.message));
  else spawnSync("open", ["-g", "-a", name, file], { timeout: 30000 });
  await pause(name === "TextEdit" ? 4000 : 12000);
  for (const where of ["behind", "front"]) {
    try {
      const pid = Number(execFileSync("pgrep", ["-x", name], { encoding: "utf8" }).split("\n")[0]);
      const read = async () => (await sky.get_app_state({ app: name, showBounds: true, disableDiff: true, capture: false })).text;
      const person = await place(where, pid);
      const list = await read();
      const [, width, height] = /window[^\n]* bounds=[-\d.]+,[-\d.]+,([\d.]+),([\d.]+)/.exec(list).map(Number);
      const count = (text) => Number(/canvas (\d+)/.exec(text)?.[1] ?? -1);
      let got, words;
      if (name === "TextEdit") {
        const before = sky.trees.get(sky.lastResolvedAppId);
        const area = before.nodes.find((node) => /AXTextArea|text entry area/.test(node.role) && node.bounds?.width > 120);
        if (!area) throw new Error("no text area in the document");
        const { x, y } = area.bounds;
        words = said(await act(name, "drag", { from_x: x + 8, from_y: y + 8, to_x: x + 120, to_y: y + 8 }));
        await pause(500);
        await read();
        const after = sky.trees.get(sky.lastResolvedAppId);
        const selected = selectedAfterDrag(before, after);
        got = selected ? `selected ${JSON.stringify(selected.slice(0, 60))}` : "no new selection observed";
        if (selected && words) wrong.push(`TextEdit ${where}: selected text but reported an unchanged window`);
      } else {
        const before = sky.trees.get(sky.lastResolvedAppId);
        const began = Date.now();
        words = said(await act(name, "click", { x: width / 2, y: height * 0.7 }));
        const returned = Date.now();
        await pause(700);
        const later = await read();
        const after = sky.trees.get(sky.lastResolvedAppId);
        const clicked = Number(/canvas \d+ at (\d+)/.exec(later)?.[1]);
        got = `${count(list)} to ${count(later)} clicks`;
        console.log("Canvas observation", { name, where, got, from: before.windowRef?.id, to: after.windowRef?.id,
          titleChanged: before.windowTitle !== after.windowTitle, clickMs: clicked - began, returnedMs: returned - began, words });
        if (count(later) > count(list) && words) wrong.push(`${name} ${where}: the counter advanced but the click was reported unchanged`);
        if (name === "Safari" && where === "front" && (count(list) < 0 || count(later) !== count(list) + 1)) {
          wrong.push("Safari: did not verify exactly one foreground canvas click");
        }
      }
      others.push({ App: name, Where: where, Result: got, "The agent is told": words.slice(0, 60) || "nothing", "The person's window": person() });
    } catch (error) {
      if (name === "Safari" && where === "front") wrong.push("Safari foreground canvas trial failed: " + error.message);
      others.push({ App: name, Where: where, Result: `not tried: ${error.message.slice(0, 250)}` });
    }
  }
  spawnSync("pkill", ["-9", "-x", name], { timeout: 10000 });
}
print("Ordinary apps: a drag over text, a click on a canvas", ["App", "Where", "Result", "The agent is told", "The person's window"], others);
writeFileSync(path.join(out, "table.json"), JSON.stringify(table, null, 1));
await sky.backend.close();
app.kill();
cover.kill();
for (const line of wrong) console.log(`not as expected: ${line}`);
process.exit(wrong.length ? 1 : 0);
