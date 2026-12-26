// Two sessions and one computer, through the server as a host uses it, on a runner's own screen (Windows and Linux): one has just looked at the screen, the
// other's attached app takes a held key in no other way than with the person's keyboard. Whose name the sign says then, whom its Stop ends, and when the key is
// up in the app itself. A GitHub-hosted runner only, never someone's screen.
//   node scripts/pill/two.mjs <folder>
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { ACCESS_META } from "../../src/access.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../../src/repl/server.mjs";
import { createSky } from "../../src/sky.mjs";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
  console.error("pill: it opens windows on the screen: a GitHub-hosted runner only");
  process.exit(2);
}
const out = path.resolve(process.argv[2]), here = import.meta.dirname, windows = process.platform === "win32", tools = path.join(out, "tools.exe");
mkdirSync(out, { recursive: true });
if (windows && !existsSync(tools)) {
  execFileSync(path.join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"), ["/nologo", "/target:winexe", `/out:${tools}`, "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", path.join(here, "tools.cs")], { stdio: "inherit" });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const problems = [];
const check = (what, ok, more = "") => { console.log(`two: ${ok ? "ok" : "NOT"} ${what}${more === "" ? "" : ` (${JSON.stringify(more)})`}`); if (!ok) problems.push(what); };
const until = async (done, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (done()) return true; await sleep(10); } return false; };
const run = (args) => (windows ? [tools, args] : ["python3", [path.join(here, args[0] === "stage" ? "stage.py" : "person.py"), ...(args[0] === "stage" ? args.slice(1) : args)]]);
const file = path.join(out, "two.jsonl");
const stage = spawn(...run(["stage", file]), { stdio: "inherit" });
const now = () => JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1));
const person = (...args) => { const [program, given] = run(args.map(String)); return execFileSync(program, given, { encoding: "utf8" }).trim(); };

const sky = await createSky({ captureRoot: path.join(out, "shots") });
// What the sign was last told, and where it says that it stands.
let sign = null;
const pill = sky.backend.pill;
sky.backend.pill = async (state) => { const said = await pill(state); if (said?.applied) sign = { ...state, ...said }; return said; };
const input = new PassThrough(), output = new PassThrough(), replies = new Map(), stopped = [];
const send = (message) => input.write(encodeMessage(message));
const parser = createFrameParser(async (message) => {
  if (message.method === "elicitation/create") send({ jsonrpc: "2.0", id: message.id, result: { action: "accept", _meta: { persist: "session" } } });
  else if (message.id != null) replies.set(message.id, message);
  else if (message.method === "notifications/opensky/screen-stopped") stopped.push(message.params._meta[ACCESS_META].session);
});
output.on("data", (chunk) => parser(chunk));
const attached = await attachMcp({ input, output, sky, host: "moss" });
let seq = 1;
const WHO = { maple: { name: "Maple", color: "#D15F0C" }, fig: { name: "Fig", color: "#2E906A" } };
const start = (session, code) => { const id = ++seq; send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "js", arguments: { code, timeout_ms: 60_000 }, _meta: { "moss/session": session, "opensky/who": WHO[session] } } }); return id; };
const answer = async (id) => { await until(() => replies.has(id), 60_000); const { result } = replies.get(id) ?? {}; return { error: result?.isError, text: (result?.content ?? []).filter((one) => one.type === "text").map((one) => one.text).join("\n") }; };
const js = async (...args) => answer(start(...args));

try {
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { experimental: { [ACCESS_META]: { version: 1, stopped: true } } }, clientInfo: { name: "two", version: "0" } } });
  await until(() => replies.has(1) && existsSync(file) && now()?.key === true, 10_000);
  const listed = await js("fig", "nodeRepl.write(JSON.stringify(await cua.listApps()))");
  const name = windows ? "tools" : JSON.parse(listed.text.slice(listed.text.lastIndexOf("[{"))).find((one) => /stage/i.test(`${one.displayName ?? one.name} ${one.id}`))?.id;
  console.log(`two: the app is ${name}`);
  const read = await js("fig", `globalThis.stage = await cua.getApp(${JSON.stringify(name)}); nodeRepl.write("read");`);
  check("the other session reads its app", read.error === false && read.text.includes("read"), read.error ? read.text.slice(-300) : "");
  const looked = await js("maple", "await cua.screen.getScreenshot({}); nodeRepl.write('looked')");
  check("one has looked at the screen, and is named", looked.error === false && sign?.name === "Maple", looked.error ? looked.text.slice(-300) : sign);
  const hold = start("fig", "await stage.pressKey('w', { durationMs: 9000 }); nodeRepl.write('let go')");
  check("the attached app has the key", await until(() => now().held === true, 15_000), now());
  const held = Date.now();
  check("the sign says who holds it", sign?.name === "Fig" && sign.color === WHO.fig.color, sign);
  check("and stands before the key goes down", sign.windows?.length > 0);
  const refused = await js("maple", "await cua.screen.click([300, 300])");
  check("the first one is refused meanwhile: never two at the keyboard", /is using the screen/.test(refused.text), refused.text.slice(-120));
  const all = JSON.parse(person("windows", ...sign.windows)), words = all.find((one) => one.number === sign.windows[0]);
  const stop = sign.stop ? { x: words.x + sign.stop[0], y: words.y + sign.stop[1], width: sign.stop[2], height: sign.stop[3] } : all.find((one) => one.number === sign.windows[1]);
  const had = sign.windows;
  await sleep(500);
  person("click", Math.round(stop.x + stop.width / 2), Math.round(stop.y + stop.height / 2));
  const pressed = Date.now();
  check("the key is up at once", await until(() => now().held === false, 3000) && Date.now() - held < 7000, { afterThePress: Date.now() - pressed, afterTheKey: Date.now() - held });
  check("Stop was for the one it named", await until(() => stopped.length === 1) && stopped[0] === "fig", stopped);
  check("whose agent reads that", /pressed Stop on the screen/.test((await answer(hold)).text));
  await sleep(300);
  check("the sign is gone", JSON.parse(person("windows", ...had)).length === 0 && sign.owner === undefined, sign);
  // (The person's own press is over a second ago then.)
  await sleep(1500);
  const goesOn = await js("maple", "await cua.screen.getScreenshot(); await cua.screen.click([300, 300]); nodeRepl.write('goes on')");
  check("the first one works on", goesOn.error === false && goesOn.text.includes("goes on") && sign?.name === "Maple", goesOn.text.slice(-200));
  check("the stopped one does nothing more until its host says that its use is over", /pressed Stop/.test((await js("fig", "await stage.pressKey('w')")).text));
} catch (error) {
  problems.push(error.stack ?? String(error));
  console.error(error);
} finally {
  attached.close();
  await sky.backend.close?.();
  stage.kill();
}
console.log(problems.length === 0 ? "two: all right" : `two: ${problems.length} problem(s)`);
process.exit(problems.length === 0 ? 0 : 1);
