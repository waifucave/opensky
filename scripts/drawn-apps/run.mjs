// Which clicks reach a window that a program draws by itself, behind another window and in front (a Mac runner; it opens windows): first bare events, sent
// two ways, then OpenSky's own clicks, and a pawn dragged in Chess. It ends red when a target that can take a click from behind did not get OpenSky's, when a click
// that changed nothing is not said to, or when the person's window noticed anything.
//   node scripts/drawn-apps/run.mjs <folder> --python <python with PySide6 and pyobjc>
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  if (where === "behind") writeFileSync(`${person}.front`, "");
  else spawnSync("osascript", ["-e", `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`]);
  await pause(500);
  const from = lines(person).length;
  return () => lines(person).slice(from).map((l) => `${l.front}, active ${l.active}, keys ${l.key}, text ${l.text}, pointer ${l.pointer}`).join(" > ") || "nothing";
};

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
      const given = got.find((line) => line.event === 1);
      row[name] = took.includes(`${name}:click`) ? (took.some((t) => t.includes("elsewhere")) ? "yes, by its own look at the mouse: elsewhere" : "yes") : took.join(" ") || (given ? `given at ${given.x},${given.y}, not taken` : "nothing came");
      if (person() !== "nothing") touched.push(`${name}: ${person()}`);
    }
    row["The person's window"] = touched.join("; ") || "nothing";
    clicks.push(row);
  }
}
print("Clicks in a Qt Quick 6.7.2 window", ["Where", "How it was sent", ...names, "The person's window"], clicks);

// The same through OpenSky, as an agent's code has it.
const wrong = [];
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
    const person = await place(where, ready.pid);
    await act(about.id, "getAXState", { emit: false });
    // The first target begins under the title bar.
    const left = ready.targets.area[0] - 210, top = ready.targets.area[1] - 40 - 28;
    const from = lines(log).length, began = Date.now();
    let words;
    try { words = said(await act(about.id, "click", { x: x - left, y: y - top })); } catch (error) { words = `error: ${error.message}`; }
    const took = lines(log).slice(from).filter((line) => line.took).map((line) => `${line.took}:${line.what}`), ms = Date.now() - began;
    const got = took.includes(`${name}:click`);
    row[name] = `${got ? "yes" : "no"}, ${ms} ms${words ? `, told: ${words.slice(0, 60)}…` : ""}`;
    const told = /nothing in its window changed/.test(words);
    // A press in the Qt targets shows nothing by itself, but for the one that changes its colour.
    if (["area", "tap", "drawn", "child"].includes(name) && !got) wrong.push(`${where}: ${name} did not get the click`);
    if (name === "drawn" && told) wrong.push(`${where}: the click that changed the colour is said to have changed nothing`);
    if (name === "dead" && !told) wrong.push(`${where}: a click that changed nothing is not said to`);
    const saw = person();
    if (where === "behind" && saw !== "nothing") { touched.push(`${name}: ${saw}`); wrong.push(`the person's window noticed the click on ${name}: ${saw}`); }
  }
  row["The person's window"] = touched.join("; ") || "nothing";
  own.push(row);
}
print("OpenSky's own clicks in that window", ["Where", ...names, "The person's window"], own);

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

// An ordinary app that draws for itself: Chess, a pawn dragged two squares forward.
spawnSync("open", ["-g", "-a", "Chess"]);
await pause(9000);
const chess = [];
for (const [where, file] of [["behind", "e"], ["front", "d"]]) {
  try {
    const pid = Number(execFileSync("pgrep", ["-x", "Chess"], { encoding: "utf8" }).split("\n")[0]);
    const person = await place(where, pid);
    const board = async () => (await sky.get_app_state({ app: "Chess", showBounds: true, disableDiff: true, capture: false })).text;
    const list = await board();
    if (where === "behind") console.log(list.split("\n").slice(0, 80).join("\n"));
    // Chess says where its squares are counted from the window's lower edge.
    const tall = Number(/window[^\n]* bounds=[-\d.]+,[-\d.]+,[\d.]+,([\d.]+)/.exec(list)?.[1] ?? 0);
    const spot = (square) => { const line = list.split("\n").find((one) => new RegExp(`[, ]${square}\\b`).test(one)); const n = /bounds=(-?[\d.]+),(-?[\d.]+),([\d.]+),([\d.]+)/.exec(line ?? ""); if (!n) throw new Error(`no place for ${square}: ${line}`); return [Number(n[1]) + Number(n[3]) / 2, tall - Number(n[2]) - Number(n[4]) / 2]; };
    const [a, b] = [spot(`${file}2`), spot(`${file}4`)];
    await act("Chess", "drag", { from_x: a[0], from_y: a[1], to_x: b[0], to_y: b[1] });
    await pause(2500);
    const after = await board();
    try { const shot = await sky.captureFresh("Chess"); writeFileSync(path.join(out, `chess-${where}.png`), readFileSync(fileURLToPath(shot.url))); } catch (error) { console.log(`no picture of Chess: ${error.message}`); }
    const moved = new RegExp(`white pawn, ${file}4`).test(after);
    const saw = person();
    if (where === "behind" && saw !== "nothing") wrong.push(`the person's window noticed the drag in Chess: ${saw}`);
    chess.push({ Where: where, Move: `${file}2 to ${file}4`, "The pawn stands there": moved ? "yes" : "no", "The person's window": saw });
  } catch (error) { chess.push({ Where: where, Move: file, "The pawn stands there": `not tried: ${error.message.slice(0, 300)}` }); }
}
print("Chess: a pawn dragged by OpenSky", ["Where", "Move", "The pawn stands there", "The person's window"], chess);
writeFileSync(path.join(out, "table.json"), JSON.stringify(table, null, 1));
await sky.backend.close();
spawnSync("pkill", ["-x", "Chess"]);
app.kill();
cover.kill();
for (const line of wrong) console.log(`not as expected: ${line}`);
process.exit(wrong.length ? 1 : 0);
