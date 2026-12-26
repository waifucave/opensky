// Which clicks reach a window that a program draws by itself, behind another window and in front (a Mac runner; it opens windows).
//   node scripts/drawn-apps/run.mjs <folder> --python <python with PySide6 and pyobjc>
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
  for (const way of ["as-now", "inside", "inside,move,held", "key,inside", "key,inside,move,held"]) {
    const row = { Where: where, "How it was sent": way };
    const touched = [];
    for (const [name, [x, y]] of Object.entries(ready.targets)) {
      const person = await place(where, ready.pid);
      const from = lines(log).length;
      send("click", ready.pid, name === "over" ? ready.over : ready.window, x, y, way);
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

// An ordinary app that draws for itself: Chess, a pawn dragged two squares forward.
const running = (name) => { try { return Number(execFileSync("pgrep", ["-x", name], { encoding: "utf8" }).split("\n")[0]); } catch { return 0; } };
const picture = (window, name) => { const file = path.join(out, `${name}.png`); spawnSync("screencapture", ["-x", "-o", `-l${window}`, file], { timeout: 20000 }); try { return createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12); } catch { return "no picture"; } };
spawnSync("open", ["-g", "-a", "Chess"]);
await pause(9000);
const chess = running("Chess");
const chessRows = [];
if (chess) {
  let n = 0;
  for (const where of ["behind", "front"]) for (const way of ["as-now,held", "inside,held", "key,inside,held"]) {
    const person = await place(where, chess);
    const w = JSON.parse(send("window", chess) || "{}");
    // The white pawns stand in the lower part of the board; a different one each time.
    const from = [w.x + w.width * (0.24 + 0.075 * n), w.y + w.height * 0.74], to = [from[0], w.y + w.height * 0.56];
    const under = send("at", chess, ...from);
    const before = picture(w.window, `chess-${n}-before`), calm = (await pause(1200), picture(w.window, `chess-${n}-calm`));
    send("drag", chess, w.window, ...from, ...to, way);
    await pause(1500);
    const after = picture(w.window, `chess-${n}-after`);
    chessRows.push({ Where: where, "How it was sent": way, "Under the point": under, "Still before": before === calm ? "yes" : "no", "Changed after": calm === after ? "no" : "yes", "The person's window": person() });
    n += 1;
  }
}
print("Chess: a pawn dragged", ["Where", "How it was sent", "Under the point", "Still before", "Changed after", "The person's window"], chessRows);

// A shortcut to an app that stays behind: Command+A in TextEdit.
const note = path.join(out, "note.txt");
writeFileSync(note, "alpha beta gamma\n");
spawnSync("open", ["-g", "-a", "TextEdit", note]);
await pause(5000);
const edit = running("TextEdit"), keyRows = [];
if (edit) for (const way of ["plain", "key"]) {
  const person = await place("behind", edit);
  const w = JSON.parse(send("window", edit) || "{}");
  const before = send("selected", edit);
  send("select-all", edit, w.window, way);
  await pause(400);
  keyRows.push({ "How it was sent": way, "Selected before": before, "Selected after": send("selected", edit), "The person's window": person() });
}
print("Command+A in TextEdit behind", ["How it was sent", "Selected before", "Selected after", "The person's window"], keyRows);
writeFileSync(path.join(out, "table.json"), JSON.stringify(table, null, 1));
for (const pid of [chess, edit]) if (pid) process.kill(pid);
app.kill();
cover.kill();
