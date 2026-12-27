// What a host hears of a look and an act (src/look.mjs), on a real desktop: that the pointer's place lies on what was clicked, in the very picture that came with
// it, and that an act takes no longer for it. The server runs as a host starts it, three times: the version before, this one with a host that doesn't ask, and
// with one that does. GitHub's runners alone.
//   node scripts/look/proof.mjs <out> <checkout of the version before>
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { stats } from "../../bench/lib.mjs";
import { pngSize } from "../../src/png.mjs";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") throw new Error("A GitHub-hosted runner only");
const out = path.resolve(process.argv[2]), before = path.resolve(process.argv[3]);
const file = (name) => path.join(out, name);
const pill = (name) => path.resolve("scripts/pill", name);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mac = process.platform === "darwin", windows = process.platform === "win32";
mkdirSync(out, { recursive: true });
const problems = [];
const check = (what, ok, more = "") => { console.log(ok ? "ok" : "NOT", what, typeof more === "string" ? more : JSON.stringify(more)); if (!ok) problems.push(what); };
async function until(test, ms = 8_000) {
  const end = Date.now() + ms;
  while (!test() && Date.now() < end) await pause(20);
  return Boolean(test());
}

// ---- an ordinary window that says what reached it
let stage, target, spots, hits;
if (mac) {
  execFileSync("swiftc", ["scripts/pointer/stage.swift", "-o", file("Maple")], { stdio: "inherit" });
  copyFileSync(file("Maple"), file("Fig"));
  const presses = [], events = [];
  stage = spawn(file("Maple"), [], { stdio: ["pipe", "pipe", "inherit"] });
  createInterface({ input: stage.stdout }).on("line", (line) => { const e = JSON.parse(line); events.push(e); if (e.press) presses.push(e.press); });
  if (!await until(() => events.some((e) => e.key))) throw new Error("the window did not open");
  target = file("Maple");
  spots = [[132, 116], [262, 90]];
  hits = () => presses.length;
} else {
  const log = file("stage.jsonl");
  if (windows) {
    execFileSync(path.join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
      ["/nologo", "/target:winexe", "/out:" + file("tools.exe"), "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", pill("tools.cs")], { stdio: "inherit" });
    stage = spawn(file("tools.exe"), ["stage", log, "button"]);
    target = "tools";
    // The button at (400, 100) of the window's inside, under its title bar.
    spots = [[470, 156], [440, 150]];
  } else {
    stage = spawn("python3", [pill("stage.py"), log, "button"], { stdio: "inherit", env: { ...process.env, GDK_BACKEND: "x11", GTK_USE_PORTAL: "0" } });
    target = pill("stage.py");
    spots = [[470, 125], [430, 120]];
  }
  if (!await until(() => existsSync(log), 20_000)) throw new Error("the window did not open");
  hits = () => (existsSync(log + ".saved") ? readFileSync(log + ".saved", "utf8").length : 0);
}

// ---- the server, as a host runs it
const helpers = [];
async function server(root, takes) {
  // On a Mac a host starts the helper itself, and the server reaches it on a socket.
  let there = {};
  if (mac) {
    const at = path.join("/tmp", `opensky-look-${process.pid}-${helpers.length}.sock`);
    helpers.push(spawn(process.env.OPENSKY_DRIVER, ["--socket", at, "--idle-exit", "900"], { stdio: "inherit" }));
    if (!await until(() => existsSync(at), 20_000)) throw new Error("the helper doesn't listen");
    there = { OPENSKY_HELPER_SOCKET: at };
  }
  const child = spawn(process.execPath, [path.join(root, "src/cli.mjs"), "repl"], { cwd: root, stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...there, OPENSKY_HOST: "moss", OPENSKY_MODULES: "off" } });
  const looks = [], waiting = new Map();
  let id = 100;
  const say = (m) => child.stdin.write(JSON.stringify(m) + "\n");
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.startsWith("{")) return;
    const m = JSON.parse(line);
    if (m.method === "elicitation/create") say({ jsonrpc: "2.0", id: m.id, result: { action: m.params._meta["opensky/access"].kind === "aside" ? "decline" : "accept" } });
    else if (m.method === "notifications/opensky/look") looks.push({ at: performance.now(), ...m.params._meta["opensky/access"] });
    else if (m.id != null) { waiting.get(m.id)?.(m); waiting.delete(m.id); }
  });
  const ask = (method, params) => new Promise((resolve, reject) => {
    const late = setTimeout(() => reject(new Error(`${method} had no answer in 90 seconds`)), 90_000);
    waiting.set(++id, (m) => { clearTimeout(late); resolve(m); });
    say({ jsonrpc: "2.0", id, method, params });
  });
  await ask("initialize", { protocolVersion: "2025-06-18", capabilities: { experimental: { "opensky/access": { version: 1, ...takes } } } });
  const js = async (code) => {
    const { result, error } = await ask("tools/call", { name: "js", arguments: { code, title: "The proof", timeout_ms: 60_000 }, _meta: { "moss/session": "s_proof" } });
    if (error || result.isError) throw new Error(JSON.stringify(error ?? result.content.filter((c) => c.type === "text")).slice(0, 800));
    return result;
  };
  return { js, looks, close: () => { child.stdin.end(); } };
}

function sizeOf(bytes) {
  if (bytes[0] === 0x89) { const s = pngSize(bytes); return [s.width, s.height]; }
  for (let at = 2; at < bytes.length;) {
    const kind = bytes[at + 1], length = bytes.readUInt16BE(at + 2);
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
    at += 2 + length;
  }
  throw new Error("no size in the picture");
}

const all = [["before", await server(before, {})], ["not asked for", await server(process.cwd(), {})], ["asked for", await server(process.cwd(), { look: true })]];
try {
  for (const [, s] of all) await s.js(`globalThis.app = await cua.getApp(${JSON.stringify(target)}); await app.getScreenshot({ emit: false }); "attached"`);
  const heard = all[2][1];
  await pause(1_300);
  // The place, in the picture that came with it.
  for (const [n, spot] of spots.entries()) {
    heard.looks.length = 0;
    const had = hits();
    const shown = await heard.js(`await app.getScreenshot(); await app.click([${spot}]); "clicked"`);
    check("the click reached the window", await until(() => hits() > had), { spot });
    // The word on the click comes at most a second after the one on the picture: the last one holds.
    await until(() => heard.looks.some((l) => l.image), 3_000);
    await pause(1_500);
    const look = heard.looks.findLast((l) => l.pointer), pictured = heard.looks.findLast((l) => l.image);
    check("the picture and the pointer were told", Boolean(look && pictured), heard.looks.map(({ image, ...l }) => ({ ...l, image: image?.length })));
    if (!look || !pictured) continue;
    const bytes = Buffer.from(pictured.image, "base64"), [width, height] = sizeOf(bytes);
    check("it is the very picture the agent got", shown.content.some((c) => c.type === "image" && c.data === pictured.image));
    const at = [look.pointer.x * width, look.pointer.y * height];
    check("the told place is where the click went, to the pixel", Math.abs(at[0] - spot[0]) <= 1 && Math.abs(at[1] - spot[1]) <= 1, { at, spot, width, height, app: look.app, title: look.title });
    writeFileSync(file(`look-${n}.json`), JSON.stringify({ pointer: look.pointer, width, height, app: look.app, title: look.title }));
    writeFileSync(file(`look-${n}.${bytes[0] === 0x89 ? "png" : "jpeg"}`), bytes);
    await pause(1_100);
  }
  check("nothing is told to a host that doesn't ask", all[0][1].looks.length + all[1][1].looks.length === 0);
  // The time of one act, as the script sees it, and of a picture; the three in turn, so that a busy runner favours none.
  const rows = [];
  for (const [what, act] of [["a click", `await app.click([${spots[0]}])`], ["a picture", "await app.getScreenshot({ emit: false })"], ["a picture and a click", `await app.getScreenshot({ emit: false }); await app.click([${spots[0]}])`]]) {
    const samples = all.map(() => []);
    for (let round = 0; round < 34; round++) {
      for (let k = 0; k < all.length; k++) {
        const i = (k + round) % all.length;
        const answer = await all[i][1].js(`{ const began = performance.now(); for (let n = 0; n < 2; n++) { ${act}; } console.log("took " + (performance.now() - began) / 2 + " ms"); }`);
        const took = Number(/took ([0-9.]+) ms/.exec(answer.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"))?.[1]);
        if (!(took > 0)) throw new Error("no time was measured: " + JSON.stringify(answer.content).slice(0, 300));
        if (round >= 4) samples[i].push(took);
      }
    }
    for (const [i, s] of samples.entries()) rows.push({ what, how: all[i][0], ...stats(s) });
  }
  for (const row of rows) console.log("TIME", JSON.stringify(row));
  writeFileSync(file("times.json"), JSON.stringify(rows, null, 1));
  if (problems.length) throw new Error(problems.join("; "));
} finally {
  for (const [, s] of all) s.close();
  await pause(500);
  stage?.kill();
  for (const helper of helpers) helper.kill();
}
