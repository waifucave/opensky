// A press as to the active app, with OpenSky's own helper, on a desktop where a person types in another window (a Mac runner; it opens windows and types).
// The ordinary press beside it is what it is compared with. It ends red when a press as to the active app isn't taken, isn't taken back, or costs the person
// a letter, the front, the keys or the pointer.
//   node scripts/as-active/run.mjs <folder> [--python <python with PySide6 and pyobjc>]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDispatch } from "../../src/cua.mjs";
import { createSky } from "../../src/sky.mjs";

if (process.env.GITHUB_ACTIONS !== "true") throw new Error("this opens windows, clicks and types: a runner only");
const here = path.dirname(fileURLToPath(import.meta.url)), out = path.resolve(process.argv[2]);
const python = process.argv.includes("--python") ? process.argv[process.argv.indexOf("--python") + 1] : null;
mkdirSync(out, { recursive: true });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const wrong = [], notes = [];
const expect = (ok, what) => { if (!ok) { wrong.push(what); console.log(`NOT AS EXPECTED: ${what}`); } };

// Both are apps of their own, so that OpenSky knows them by their identifiers.
function build(name) {
  const contents = path.join(out, `${name}.app`, "Contents"), id = `com.waifucave.opensky.${name}`;
  mkdirSync(path.join(contents, "MacOS"), { recursive: true });
  writeFileSync(path.join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>${name}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
  const program = path.join(contents, "MacOS", name);
  execFileSync("swiftc", ["-suppress-warnings", "-o", program, path.join(here, `${name}.swift`)]);
  const log = path.join(out, `${name}.jsonl`);
  return { id, log, child: spawn(program, [log], { stdio: "inherit" }) };
}
async function until(what, test, ms = 8000) {
  for (const end = Date.now() + ms; ;) {
    const got = test();
    if (got) return got;
    if (Date.now() > end) throw new Error(`waited for ${what}`);
    await pause(10);
  }
}
async function tell(side, command, done = "did") {
  const from = lines(side.log).length;
  writeFileSync(`${side.log}.tmp`, command);
  renameSync(`${side.log}.tmp`, `${side.log}.do`);
  await until(`${command}`, () => lines(side.log).slice(from).some((line) => line[done] === command));
}

const receiver = build("receiver");
const ready = await until("the receiver", () => lines(receiver.log).find((line) => line.ready));
const person = build("person");
await until("the person's window", () => lines(person.log).some((line) => line.active && line.key));
await tell(person, `over ${ready.window}`);
const sky = await createSky({ captureRoot: path.join(out, "shots") });
const grants = await sky.backend.doctor();
console.log(JSON.stringify({ system: execFileSync("sw_vers", { encoding: "utf8" }).trim().replaceAll("\n", " "), ready, grants }));
if (!grants.accessibility) throw new Error("the helper may not act here");
const cua = createDispatch(sky, { host: "moss" });
const about = { id: receiver.id, pid: ready.pid };
const act = (method, payload = {}) => cua.dispatch("app", { appId: receiver.id, method, payload });
const said = (result) => (result.emits ?? []).filter((item) => item.type === "text").map((item) => item.text).join(" ");
const latest = () => lines(person.log).at(-1);

/** The person's window in front, with the keys, at that place, and the receiver behind it. */
async function settle(where) {
  const ok = () => { const now = latest(); return now.front === person.child.pid && now.active && now.key && !now.above; };
  if (!ok() || settle.where !== where) { await tell(person, where); await until("the person's window in front", ok); }
  settle.where = where;
}
/** What the person's side saw from here on. */
function watching() {
  const before = latest(), at = lines(person.log).length;
  return () => {
    const seen = lines(person.log).slice(at), now = latest();
    const changes = (test) => seen.filter((line, i) => test(line) && !(i && test(seen[i - 1]))).length;
    return { front: changes((line) => line.front !== person.child.pid), keys: changes((line) => !line.key || !line.active), pointer: changes((line) => line.pointer !== before.pointer),
      above: changes((line) => line.above), sent: now.sent - before.sent, typed: now.text - before.text, plain: now.plain };
  };
}
const arrived = (from) => lines(receiver.log).slice(from);
const mark = () => lines(receiver.log).length;
const leaked = (rows) => rows.filter((row) => row.event === "key").length;

// Widely separate places, in the left half by the receiver's own rule and in the right one by macOS's.
const spot = (n) => { const left = n % 2 === 0; return { half: left ? "own" : "plain", x: ready.x + (left ? 12 : 212) + (n * 73 % 11) * 16, y: ready.y + 20 + (n * 37 % 13) * 20 }; };
const table = [];
async function cell(kind, where, asActive, count) {
  const row = { Act: kind, Window: where === "cover" ? "covered" : "beside", "As to the active app": asActive ? "yes" : "no", Acts: count, Arrived: 0, "Taken, own rule": 0, "Taken, plain view": 0, "Active and keys": 0, "In order": 0, "Told that it is over": 0 };
  await settle(where);
  const start = latest();
  await tell(person, "type");
  const sum = { front: 0, keys: 0, pointer: 0, above: 0 }, times = [], spans = [], all = mark();
  const middle = (every) => Math.round(every.sort((a, b) => a - b)[Math.floor(every.length / 2)]);
  const halves = { own: 0, plain: 0 };
  for (let n = 0; n < count; n += 1) {
    await settle(where);
    const from = mark(), look = watching(), { half, x, y } = spot(n), began = performance.now();
    halves[half] += 1;
    const extra = { app: about, look: false, ...(asActive ? { asActive } : {}) };
    const reply = kind === "drag" ? await sky.backend.drag({ ...extra, fromX: x, fromY: y, toX: x + 20, toY: y + 30 })
      : await sky.backend.click({ ...extra, x, y, button: "left", count: 1, duration: kind === "held" ? 0.4 : 0 });
    times.push(performance.now() - began);
    if (asActive && (reply.asActive !== "behind" || reply.gaveBack !== undefined)) expect(false, `${kind} ${where} ${n}: the answer was ${JSON.stringify(reply)}`);
    // The other side writes down what came a moment after the answer.
    await until("its end", () => arrived(from).some((one) => one.event === "up") || !arrived(from).some((one) => one.event === "down"), 1000).catch(() => {});
    await pause(20);
    const rows = arrived(from), down = rows.find((one) => one.got === "down"), up = rows.find((one) => one.got === "up");
    const order = rows.map((one) => one.became ?? (one.event === "drag" ? null : one.event)).filter(Boolean).join(" ");
    if (asActive && order !== "active down up inactive") console.log("ORDER", kind, where, n, half, order);
    if (asActive) spans.push(((rows.find((one) => one.became === "inactive")?.t ?? NaN) - (rows.find((one) => one.became === "active")?.t ?? NaN)) * 1000);
    row.Arrived += rows.filter((one) => one.event === "down").length;
    if (down?.took && up?.took && (kind !== "drag" || up.drags > 5)) row[half === "own" ? "Taken, own rule" : "Taken, plain view"] += 1;
    row["Active and keys"] += Boolean(down?.active && down.key);
    row["In order"] += order === "active down up inactive";
    row["Told that it is over"] += rows.filter((one) => one.became).at(-1)?.became === "inactive";
    const got = look();
    for (const key of ["front", "keys", "pointer", "above"]) sum[key] += got[key] > 0;
  }
  await tell(person, "rest");
  await pause(150);
  Object.assign(row, { "Front lost": sum.front, "Keys lost": sum.keys, "Pointer moved": sum.pointer, "Came above": sum.above, Letters: `${latest().text - start.text} of ${latest().sent - start.sent}`, "Letters to it": leaked(arrived(all)),
    "Told active for, ms, middle": asActive ? middle(spans) : "", "Whole act, ms, middle": middle(times) });
  table.push(row);
  console.log("ROW", JSON.stringify(row));
  const name = `${kind} ${where}${asActive ? " as to the active app" : ""}`;
  expect(row.Arrived === count, `${name}: ${row.Arrived} of ${count} arrived`);
  for (const key of ["Front lost", "Keys lost", "Pointer moved", "Letters to it"]) expect(row[key] === 0, `${name}: ${key} ${row[key]}`);
  expect(latest().text - start.text === latest().sent - start.sent && latest().sent > start.sent, `${name}: letters ${row.Letters}`);
  if (asActive) {
    // (A plain view decides before its window gets the keys, and leaves such a press alone. What it took is in the table.)
    for (const key of ["Taken, own rule", "Active and keys"]) expect(row[key] === halves.own, `${name}: ${key} ${row[key]} of ${halves.own}`);
    for (const key of ["In order", "Told that it is over"]) expect(row[key] === count, `${name}: ${key} ${row[key]} of ${count}`);
  } else expect(row["Taken, own rule"] === 0 && row["Active and keys"] === 0, `${name}: the receiver took ${row["Taken, own rule"]} by its own rule`);
}

async function part(name, run) {
  console.log(`--- ${name}`);
  try { await run(); } catch (error) { expect(false, `${name}: ${error.code ?? ""} ${error.message}`); }
}
for (const where of ["beside", "cover"]) {
  for (const asActive of [false, true]) await part(`clicks ${where} ${asActive}`, () => cell("click", where, asActive, asActive ? 200 : 40));
  for (const asActive of [false, true]) await part(`drags ${where} ${asActive}`, () => cell("drag", where, asActive, asActive ? 50 : 10));
  await part(`held ${where}`, () => cell("held", where, true, 10));
}

// As an agent writes it, with what it is told.
const inWindow = (n) => { const { x, y } = spot(n); return { x: x - ready.x, y: y - ready.top }; };
await part("what the agent is told", async () => {
  await settle("beside");
  await act("getAXState", { emit: false });
  const words = {};
  words.ordinary = said(await act("click", inWindow(0)));
  const from = mark();
  words.asActive = said(await act("click", { ...inWindow(2), as_active: true }));
  await pause(50);
  expect(arrived(from).some((one) => one.got === "down" && one.took), "the agent's press was not taken");
  words.drag = said(await act("drag", { from_x: 30, from_y: 60, to_x: 60, to_y: 90, as_active: true }));
  notes.push(["What the agent is told", words]);
  expect(/sent as to the active app, with the window of receiver still behind/i.test(words.asActive), `the words of the press: ${words.asActive}`);
  if (grants.screenRecording) expect(/The window changed there/.test(words.asActive) && /nothing in its window changed/.test(words.ordinary), `what it saw: ${JSON.stringify(words)}`);
});

// The receiver does something of its own when it is pressed: it comes to the front, or takes the keyboard with a panel.
for (const mode of ["forward", "panel"]) {
  await part(`given back after ${mode}`, async () => {
    const rows = [];
    for (let n = 0; n < 10; n += 1) {
      await tell(receiver, mode);
      await settle("beside");
      await pause(1100);
      await act("getAXState", { emit: false });
      await tell(person, "type");
      const look = watching(), from = mark(), at = lines(person.log).length;
      let words;
      try { words = said(await act("click", { ...inWindow(2 * n), as_active: true })); } catch (error) { words = `error: ${error.message}`; }
      await pause(200);
      await tell(person, "rest");
      await pause(100);
      const seen = lines(person.log).slice(at), lost = seen.find((line) => !line.key || line.front !== person.child.pid);
      const again = lost && seen.find((line) => line.t > lost.t && line.key && line.active && line.front === person.child.pid);
      const got = look(), now = latest();
      rows.push({ taken: arrived(from).some((one) => one.took), lost: Boolean(lost), away: again ? Math.round((again.t - lost.t) * 1000) : null, said: /given their window back/.test(words), back: now.front === person.child.pid && now.key,
        letters: `${got.typed} of ${got.sent}`, toIt: leaked(arrived(from)), pointer: got.pointer });
      if (n === 0) notes.push([`What the agent is told when it does "${mode}"`, words]);
      expect(now.front === person.child.pid && now.key && now.active, `${mode} ${n}: the person doesn't have their window back: ${JSON.stringify(now)}`);
      expect(!lost || /given their window back/.test(words), `${mode} ${n}: it isn't said: ${words}`);
      expect(got.pointer === 0, `${mode} ${n}: the pointer moved`);
    }
    notes.push([`Ten presses on an app that does "${mode}"`, rows]);
    expect(rows.some((one) => one.lost), `${mode}: nothing was lost in any of ten, so nothing was shown`);
  });
}
await part("plain again", () => tell(receiver, "plain"));

await part("a press that is refused after the app was told", async () => {
  await tell(receiver, "moves");
  for (let n = 0; n < 5; n += 1) {
    await settle("beside");
    const from = mark(), { x, y } = spot(0);
    const answer = await sky.backend.click({ app: about, x: x + 30 * n, y, button: "left", count: 1, look: false, asActive: true }).then((done) => JSON.stringify(done), (error) => error.code);
    await pause(100);
    const order = arrived(from).map((one) => one.became ?? one.event).filter(Boolean).join(" ");
    notes.push([`The window moved when the app was told (${n})`, { answer, order }]);
    expect(answer === "window_changed" && order === "active inactive", `refused after the notice: ${answer}, ${order}`);
  }
  await tell(receiver, "plain");
});
const moved = 30 * 5;

for (const kind of ["click", "drag"]) await part(`Stop in a ${kind}`, async () => {
  await settle("beside");
  const from = mark(), look = watching(), { x, y } = spot(0), began = Date.now();
  const doing = kind === "click" ? sky.backend.click({ app: about, x: x + moved, y, button: "left", count: 1, duration: 5, look: false, asActive: true })
    : sky.backend.drag({ app: about, fromX: x + moved, fromY: y, toX: x + moved + 40, toY: y + 60, look: false, asActive: true });
  await until("the press", () => arrived(from).some((one) => one.event === "down"));
  const stopped = Date.now();
  await Promise.all([sky.backend.stopActs(), doing]);
  const ms = Date.now() - stopped;
  await pause(150);
  const order = arrived(from).map((one) => one.became ?? one.got).filter(Boolean).join(" ");
  notes.push([`Stop in a ${kind}`, { order, ms, drags: arrived(from).find((one) => one.got === "up")?.drags, all: Date.now() - began }]);
  expect(order === "active down up inactive" && ms < 1000, `Stop in a ${kind}: ${order}, ${ms} ms`);
  const got = look();
  expect(!got.front && !got.keys && !got.pointer, `Stop in a ${kind}: the person noticed: ${JSON.stringify(got)}`);
});

// The person's own keyboard, as the helper knows it: a press waits for a pause in the typing, as the ordinary one does.
await part("presses while the person types with pauses", async () => {
  const typist = path.join(out, "type");
  execFileSync("swiftc", ["-suppress-warnings", "-o", typist, path.join(here, "../pointer/type.swift")]);
  await settle("beside");
  await act("getAXState", { emit: false });
  const prose = "the quick brown fox jumps over the lazy dog, and then it rests a while. after that it runs on, as foxes do.";
  const from = mark(), look = watching(), child = spawn(typist, [prose, "prose"], { stdio: ["ignore", "pipe", "inherit"] });
  let typed = "", over = false, done = 0;
  child.stdout.on("data", (data) => { typed += data; });
  const ended = new Promise((end) => child.on("close", () => { over = true; end(); }));
  await pause(300);
  while (!over) { await act("click", { ...inWindow(2 * done), as_active: true }); done += 1; }
  await ended;
  await pause(200);
  const presses = arrived(from).filter((one) => one.event === "down"), strokes = typed.trim().split("\n").map((line) => line.split(" ").map(Number));
  // From the notice to the end of it, a key was down in how many of them?
  const spans = arrived(from).filter((one) => one.became);
  let met = 0;
  for (let i = 0; i + 1 < spans.length; i += 2) met += strokes.some(([down, up]) => down <= spans[i + 1].t && up >= spans[i].t);
  const got = look();
  notes.push(["Presses while the person types with pauses", { presses: done, arrived: presses.length, taken: arrived(from).filter((one) => one.got === "down" && one.took).length, letters: `${got.typed} of ${prose.length}`, lettersToIt: leaked(arrived(from)), pressesWithAKeyDown: met, front: got.front, keys: got.keys }]);
  expect(got.typed === prose.length && leaked(arrived(from)) === 0 && !got.front && !got.keys, `typing with pauses: ${JSON.stringify(got)}`);
  expect(presses.length === done && done > 0, `typing with pauses: ${presses.length} of ${done} presses arrived`);
});

await part("a minimized window", async () => {
  await tell(receiver, "mini");
  await pause(1500);
  await settle("beside");
  const from = mark(), { x, y } = spot(0);
  const answer = await sky.backend.click({ app: about, x: x + moved, y, button: "left", count: 1, look: false, asActive: true }).then((done) => JSON.stringify(done), (error) => error.code);
  await pause(150);
  notes.push(["A minimized window", { answer, came: arrived(from).map((one) => one.became ?? one.event) }]);
  expect(answer === "window_changed" && arrived(from).length === 0, `minimized: ${answer}, ${JSON.stringify(arrived(from))}`);
  await tell(receiver, "show");
  await pause(1500);
});

// A view of a Qt Quick window, and a plain view of macOS in it, which takes no click while its app is behind (scripts/drawn-apps/app.py).
if (python) await part("a Qt window", async () => {
  const log = path.join(out, "qt.jsonl");
  writeFileSync(log, "");
  const qt = spawn(python, [path.join(here, "../drawn-apps/app.py"), log], { stdio: "inherit" });
  try {
    const open = await until("the Qt window", () => lines(log).find((line) => line.ready), 60000);
    await settle("beside");
    const app = (await sky.list_apps()).find((one) => one.pid === open.pid) ?? { id: "org.python.python", pid: open.pid };
    await sky.get_app_state({ app: app.id, capture: false });
    for (const asActive of [false, true]) for (const name of ["drawn", "child", "view"]) {
      const row = { target: name, asActive, presses: 30, active: 0, taken: 0 }, look = watching();
      for (let n = 0; n < row.presses; n += 1) {
        await settle("beside");
        const from = lines(log).length, [x, y] = open.targets[name];
        await sky.backend.click({ app, x: x + n, y, button: "left", count: 1, look: false, asActive });
        await pause(60);
        const rows = lines(log).slice(from);
        row.active += Boolean(rows.find((line) => line.event === 1)?.active);
        row.taken += rows.filter((line) => line.took === name && line.what === "click").length;
      }
      const got = look();
      notes.push(["Qt", { ...row, front: got.front, keys: got.keys, pointer: got.pointer, cameAbove: got.above }]);
      if (asActive) expect(row.active === 30 && (name === "view" || row.taken === 30), `Qt ${name}: ${JSON.stringify(row)}`);
      expect(!got.front && !got.keys && !got.pointer, `Qt ${name}: the person noticed: ${JSON.stringify(got)}`);
    }
  } finally { qt.kill(); }
});

// Last, as it moves the pointer: in the middle of a held press the person goes to the app with their own mouse. It is theirs then, and stays the active one.
await part("the person goes to the app meanwhile", async () => {
  await settle("beside");
  const { x, y } = spot(0), from = mark();
  const doing = sky.backend.click({ app: about, x: x + moved, y, button: "left", count: 1, duration: 1.6, look: false, asActive: true });
  await until("the press", () => arrived(from).some((one) => one.event === "down"));
  await tell(person, `click ${ready.x + moved + 200} ${ready.top + 12}`);
  const reply = await doing;
  await pause(1500);
  await tell(receiver, "state");
  const now = latest(), last = lines(receiver.log).at(-1);
  notes.push(["The person goes to the app meanwhile", { reply, order: arrived(from).map((one) => one.became ?? one.got).filter(Boolean), front: now.front === ready.pid, active: last.active, key: last.key }]);
  expect(now.front === ready.pid && last.active && last.key && reply.gaveBack === undefined && reply.wentThere === true, `the person went there: ${JSON.stringify({ now, last, reply })}`);
});

const names = Object.keys(table[0] ?? {});
const text = ["### Presses as to the active app, and ordinary ones", "", `| ${names.join(" | ")} |`, `|${"---|".repeat(names.length)}`, ...table.map((row) => `| ${names.map((name) => row[name]).join(" | ")} |`), "", ...notes.map(([name, what]) => `- ${name}: \`${typeof what === "string" ? what.replaceAll("`", "'") : JSON.stringify(what)}\``), ""].join("\n");
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`, { flag: "a" });
await sky.backend.close();
for (const one of [receiver, person]) one.child.kill();
for (const line of wrong) console.log(`not as expected: ${line}`);
process.exit(wrong.length ? 1 : 0);
