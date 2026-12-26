// How long a person's first use of an app takes on Windows: OpenSky's server is started as MOSS starts it, asked for its tools, and `js` opens Notepad
// with the ordinary time limit. Only a machine on which nothing ran before shows a first start, so each run on GitHub is a machine of its own.
//   node scripts/windows-start/first-call.mjs --root <an OpenSky folder> [--after <ms between the list of tools and the call>] [--starts 2] [--home <folder>]
// The server gets what MOSS gives it of the environment, and the folders of an account that never ran PowerShell.
// Opens Notepad: for a runner, not for a desktop somebody uses.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ACCESS_META } from "../../src/access.mjs";
import { createFrameParser, encodeMessage } from "../../src/repl/server.mjs";

const flag = (name, otherwise) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : otherwise; };
const root = path.resolve(flag("--root", "."));
const after = Number(flag("--after", 0));
const home = path.resolve(flag("--home", mkdtempSync(path.join(tmpdir(), "opensky-start-"))));
mkdirSync(home, { recursive: true });
const seconds = (from) => `${((performance.now() - from) / 1000).toFixed(1)} s`;
const user = path.join(home, "user");
const env = { USERPROFILE: user, APPDATA: path.join(user, "AppData", "Roaming"), LOCALAPPDATA: path.join(user, "AppData", "Local"), TEMP: path.join(home, "temp"),
  OPENSKY_BROWSER_SOCKET: path.join(home, "data", "browser.sock") };
for (const folder of [env.APPDATA, env.LOCALAPPDATA, env.TEMP, path.join(home, "data")]) mkdirSync(folder, { recursive: true });
for (const [name, value] of Object.entries(process.env)) if (["PATH", "PROCESSOR_ARCHITECTURE", "SYSTEMDRIVE", "SYSTEMROOT", "USERNAME", "PROGRAMFILES"].includes(name.toUpperCase())) env[name] = value;
let failed = false;

for (let start = 1; start <= Number(flag("--starts", 2)); start += 1) {
  const kept = readdirSync(path.join(home, "data")).filter((name) => name.endsWith(".dll"));
  const began = performance.now();
  const server = spawn(process.execPath, [path.join(root, "src/cli.mjs"), "repl", "--host", "moss", "--backend", "windows"], {
    stdio: ["pipe", "pipe", "inherit"], env: env,
  });
  const waiting = new Map();
  let seq = 0;
  const send = (message) => server.stdin.write(encodeMessage({ jsonrpc: "2.0", ...message }, "ndjson"));
  const parser = createFrameParser((message) => {
    if (message.method === "elicitation/create") send({ id: message.id, result: { action: "accept" } });
    else if (!message.method) waiting.get(message.id)?.(message);
  });
  server.stdout.on("data", (chunk) => parser(chunk));
  const request = (method, params = {}) => new Promise((resolve) => { const id = `r${++seq}`; waiting.set(id, resolve); send({ id, method, params }); });
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: { experimental: { [ACCESS_META]: { version: 1 } } }, clientInfo: { name: "first-call", version: "0" } });
  await request("tools/list");
  const listed = seconds(began);
  if (after) await new Promise((resolve) => setTimeout(resolve, after));
  for (const call of ["first", "next"]) {
    const from = performance.now();
    const { result } = await request("tools/call", { name: "js", arguments: { code: "await cua.getApp('Notepad')" }, _meta: { "moss/session": "s1" } });
    const text = result.content.map((item) => item.text ?? "").join("\n");
    const works = !result.isError && /Notepad/.test(text);
    if (!works) failed = true;
    console.log(`start ${start} (${kept.length ? "a kept driver" : "no kept driver"}; tools listed after ${listed}; ${after} ms later): ${call} call ${seconds(from)}, ${works ? "Notepad read" : `failed: ${text.slice(-300)}`}`);
  }
  const ended = new Promise((resolve) => server.on("exit", resolve));
  server.stdin.end();
  await ended;
  spawnSync("taskkill", ["/F", "/IM", "notepad.exe"], { stdio: "ignore" });
}
process.exit(failed && !process.argv.includes("--measure-only") ? 1 : 0);
