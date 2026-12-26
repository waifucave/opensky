// Which clicks reach a window that a program draws by itself, behind another window and in front (a Mac runner; it opens windows).
//   node scripts/drawn-apps/run.mjs <folder> --python <python with PySide6 and pyobjc>
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.GITHUB_ACTIONS !== "true") throw new Error("this opens windows and clicks: a runner only");
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2]);
const python = process.argv[process.argv.indexOf("--python") + 1];
mkdirSync(out, { recursive: true });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const log = path.join(out, "app.jsonl"), person = path.join(out, "person.txt");
for (const file of [log, person]) writeFileSync(file, "");
for (const [name, source] of [["send", "drawn-apps/send.swift"], ["Person", "desktop-proof/person.swift"]]) execFileSync("swiftc", ["-o", path.join(out, name), path.join(here, "..", source)]);
const read = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const app = spawn(python, [path.join(here, "app.py"), log], { stdio: "inherit" });
const cover = spawn(path.join(out, "Person"), [person], { stdio: "inherit" });
let ready;
for (let i = 0; i < 120 && !ready; i += 1) { await pause(500); ready = read().find((line) => line.ready); }
if (!ready) { app.kill(); cover.kill(); throw new Error("the drawn window did not open"); }
console.log(JSON.stringify(ready));
const sees = () => { try { return JSON.parse(readFileSync(`${person}.json`, "utf8")); } catch { return {}; } };
const [left, top] = [ready.targets.area[0] - 210, ready.targets.area[1] - 45];

const WAYS = ["as-now", "count", "held", "move", "inside", "inside,count", "inside,count,move", "inside,count,held", "key", "key,inside,count", "key,inside,count,move,held"];
const table = [];
for (const place of ["behind", "front"]) {
  for (const way of WAYS) {
    const row = { place, way };
    for (const [name, [x, y]] of Object.entries(ready.targets)) {
      if (place === "behind") writeFileSync(`${person}.front`, "");
      else spawnSync("osascript", ["-e", `tell application "System Events" to set frontmost of (first process whose unix id is ${ready.pid}) to true`]);
      await pause(500);
      const before = sees();
      const from = read().length;
      const window = name === "over" && way !== "as-now" ? ready.over : ready.window;
      const [wx, wy] = window === ready.over ? [x - left, 90 - (y - top - 540)] : [x - left, 630 - (y - top)];
      const sent = spawnSync(path.join(out, "send"), [ready.pid, window, x, y, wx, wy, way].map(String), { encoding: "utf8" });
      await pause(250);
      const lines = read().slice(from);
      const took = lines.filter((line) => line.took).map((line) => `${line.took}:${line.what}`);
      const events = lines.filter((line) => line.event);
      const after = sees();
      row[name] = took.includes(`${name}:click`) ? "yes" : took.length ? took.join(" ") : events.length ? `given ${events.map((e) => `${e.event}@${e.x},${e.y}`).join(" ")}` : "nothing";
      if (sent.stdout) row.said = sent.stdout.trim();
      if (before.front !== after.front) row.moved = `${before.front} -> ${after.front}`;
      if (name === "area") row.event = JSON.stringify(events[0] ?? null);
    }
    table.push(row);
    console.log(JSON.stringify(row));
  }
}
writeFileSync(path.join(out, "table.json"), JSON.stringify({ ready, table }, null, 1));
const names = Object.keys(ready.targets);
const lines = [`| Where | How it was sent | ${names.join(" | ")} | Front changed |`, `|${"---|".repeat(names.length + 3)}`, ...table.map((r) => `| ${r.place} | ${r.way} | ${names.map((n) => r[n]).join(" | ")} | ${r.moved ?? "no"} |`)];
console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`, { flag: "a" });
app.kill();
cover.kill();
