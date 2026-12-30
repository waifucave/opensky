// Runs ordinary apps on a Windows, Linux or Mac desktop through the MCP server, as a host does, and writes down what
// worked and how. A window of "the person" sits in front with an empty text box: an act counts as background only if
// that window is still in front afterwards, its box is still empty and the pointer has not moved. "brief" is an app that
// came to the front by itself for a moment, after which the person's window was put back.
//   node scripts/desktop-proof.mjs --out <folder> [--electron <electron program>] [--only <app,app>]
// Needs a desktop nobody is using. On a Mac the helper needs both permissions, and macOS's own question at an app's first
// picture must have been answered: the run ends when such a window is open. Writes proof.md, proof.json and a picture per app.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { ACCESS_META, FREE_NOTICE, KIND_BUSY, createMemoryAccessHost } from "../src/access.mjs";
import { isOffLimits } from "../src/app-rules.mjs";
import { pngSize } from "../src/png.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { createSky } from "../src/sky.mjs";
import { macApps } from "./desktop-proof/mac.mjs";
import { readyToRead } from "./desktop-proof/ready.mjs";
import { chromePage } from "./desktop-proof/chrome-page.mjs";

const here = path.join(path.dirname(fileURLToPath(import.meta.url)), "desktop-proof");
const flag = (name) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : null; };
const out = path.resolve(flag("--out") ?? "desktop-proof-out");
mkdirSync(out, { recursive: true });
const windows = process.platform === "win32";
const mac = process.platform === "darwin";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const files = path.join(out, "files");
mkdirSync(files, { recursive: true });
const note = path.join(files, "note.txt");
writeFileSync(note, "alpha beta\n");
writeFileSync(path.join(files, "second.txt"), "second\n");
const page = path.join(out, "page.html");
copyFileSync(path.join(here, "page.html"), page);
copyFileSync(path.join(here, "electron-main.cjs"), path.join(out, "main.cjs"));
const ownPage = path.join(out, "own.html");
writeFileSync(ownPage, '<!doctype html><meta charset="utf-8"><title>Own tab</title><h1>A page of its own</h1><p><button onclick="this.textContent = \'pressed\'">Press me</button></p>');
writeFileSync(path.join(out, "package.json"), JSON.stringify({ name: "opensky-page", version: "1.0.0", main: "main.cjs" }));
const personFile = path.join(out, "person.txt");
const children = [];
const start = (program, args, stdio = "ignore") => { const child = spawn(program, args, { stdio, detached: !windows }); child.on("error", (error) => console.log(`did not start ${program}: ${error.message}`)); children.push(child); return child; };

// ---- the server, as a host uses it

const sky = await createSky({ captureRoot: path.join(out, "shots") });
// Use the very same two reads as the agent, including rows beyond the
// first printed page. The MCP sessions share this native backend.
let latestTree;
if (!windows && !mac) {
  const tree = sky.backend.tree;
  sky.backend.tree = async (...args) => (latestTree = await tree(...args));
}
if (mac) {
  // Without both permissions macOS would ask for them; this run never makes it ask.
  const state = await sky.backend.doctor();
  if (state.accessibility !== true || state.screenRecording !== true) { console.log(`the helper lacks a permission: ${JSON.stringify(state)}`); process.exit(2); }
}
// The Mac driver sends no word on how it reached an app: only the foreground calls take the pointer and the keys.
if (mac) {
  const input = sky.backend.screenInput;
  sky.backend.screenInput = (act) => { sky.backend.lastHow = "foreground"; return input(act); };
}
const store = createMemoryAccessHost((request) => { console.log(`  card: ${request.kind} ${request.id} "${request.name}"`); return "session"; });
const input = new PassThrough();
const output = new PassThrough();
const waiting = new Map();
const send = (message) => input.write(encodeMessage(message));
/** The host's part besides the cards: which app it was told the person is using, and which it heard is free again. */
const told = { busy: [], free: [] };
output.on("data", createFrameParser(async (message) => {
  if (message.method === FREE_NOTICE) told.free.push(message.params._meta[ACCESS_META].id);
  else if (message.method === "elicitation/create") {
    const question = message.params._meta[ACCESS_META];
    if (question.kind === KIND_BUSY) told.busy.push(question.id);
    const answer = question.kind === KIND_BUSY ? "allow" : await store.ask(question);
    send({ jsonrpc: "2.0", id: message.id, result: { action: { allow: "accept", refuse: "decline", later: "cancel" }[answer] } });
  } else waiting.get(message.id)?.(message);
}));
// On Windows and Linux js has no modules, as MOSS runs it there.
await attachMcp({ input, output, sky, host: "moss", modules: mac, extension: false });
let seq = 1000;
const request = (method, params) => new Promise((resolve) => { const id = ++seq; waiting.set(id, resolve); send({ jsonrpc: "2.0", id, method, params }); });
await request("initialize", { protocolVersion: "2025-06-18", capabilities: { experimental: { [ACCESS_META]: { version: 1, busy: true } } }, clientInfo: { name: "desktop-proof", version: "0" } });
// What an agent is told of the person's browser, in the tool's own description: the rows below use that call as it stands there.
const { result: { tools } } = await request("tools/list");
const [, GUIDE_BROWSER] = /const chrome = await cua\.getApp\("([^"]+)"\)/.exec(tools.find((tool) => tool.name === "js").description);
async function js(code) {
  const { result } = await request("tools/call", { name: "js", arguments: { code, timeout_ms: 90000 }, _meta: { "moss/session": "proof" } });
  const text = result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
  if (result.isError) throw new Error(text.split("\n").slice(-3).join(" ").slice(0, 400));
  return { text, pictures: result.content.filter((item) => item.type === "image") };
}

// ---- the person's side, looked at without the driver

function powershell(command) { return execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { encoding: "utf8" }).trim(); }
// On a Mac the person's own window writes down four times a second what is in front and where the pointer is.
const macSees = () => JSON.parse(readFileSync(`${personFile}.json`, "utf8"));
function pointer() {
  if (mac) return macSees().pointer;
  return windows ? powershell("Add-Type -AssemblyName System.Windows.Forms; $p = [Windows.Forms.Cursor]::Position; \"$($p.X),$($p.Y)\"")
    : execFileSync("xdotool", ["getmouselocation"], { encoding: "utf8" }).split(" ").slice(0, 2).join(",");
}
function inFront() {
  if (mac) return macSees().front;
  if (!windows) return execFileSync("xdotool", ["getactivewindow", "getwindowname"], { encoding: "utf8" }).trim();
  return powershell("Add-Type -Name W -Namespace P -MemberDefinition '[DllImport(\"user32.dll\")] public static extern System.IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder t, int n);'; $t = New-Object Text.StringBuilder 256; [void][P.W]::GetWindowText([P.W]::GetForegroundWindow(), $t, 256); $t.ToString()");
}
// On Linux every change of the window in front is noted with its time, so a row that moved the person says what moved and when.
const fronts = [];
function watchFronts() {
  if (windows || mac) return;
  const spy = start("xprop", ["-spy", "-root", "_NET_ACTIVE_WINDOW"], ["ignore", "pipe", "ignore"]);
  spy.stdout.setEncoding("utf8").on("data", (chunk) => {
    for (const [, id] of chunk.matchAll(/# (0x[0-9a-f]+)/g)) {
      let name = "no window";
      try { if (id !== "0x0") name = execFileSync("xdotool", ["getwindowname", String(Number(id))], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { name = "a window that is gone"; }
      fronts.push({ at: Date.now(), name });
    }
  });
}
function whatMoved(before, after, typed, since) {
  const said = [];
  if (before.front !== after.front) said.push(`in front: "${before.front}" -> "${after.front}"`);
  if (before.pointer !== after.pointer) said.push(`pointer: ${before.pointer} -> ${after.pointer}`);
  if (typed) said.push("the person's box got text");
  for (const { at, name } of fronts) if (at >= since) said.push(`+${at - since} ms "${name}" came to the front`);
  return said.join("; ");
}
async function personInFront() {
  if (mac) { writeFileSync(`${personFile}.front`, ""); await pause(700); }
  else if (!windows) execFileSync("xdotool", ["search", "--name", "^Person$", "windowactivate", "--sync"]);
  else powershell("$s = New-Object -ComObject WScript.Shell; [void]$s.AppActivate('Person')");
  await pause(1000);
}

// A question of macOS itself on the screen, or MOSS in front, is the person's: the run ends there and leaves it as it is.
function stopForThePerson() {
  if (!mac) return;
  const { front, frontId, owners } = macSees();
  if (isOffLimits({ id: frontId })) throw new Error(`stopped: ${front} is in front, which only the person answers`);
  const asking = owners.split(" ").find((id) => id.startsWith("com.apple.") && isOffLimits({ id }));
  if (asking) throw new Error(`stopped: a window of ${asking} is open, which only the person answers`);
}

const rows = [];
async function row(app, what, expected, body) {
  stopForThePerson();
  const before = { front: inFront(), pointer: pointer() };
  const coveredChrome = windows && app === "Chrome" && (what === "picture while covered" || what === "type into a field");
  sky.backend.lastHow = null;
  const since = Date.now();
  let detail = "";
  let ok = false;
  try {
    if (coveredChrome) must(before.front === "Person", "the loaded Chrome form is not behind the person's window");
    detail = String(await body() ?? "");
    ok = true;
  } catch (error) { detail = error instanceof Error ? error.message : String(error); }
  if (mac) await pause(700);
  const how = sky.backend.lastHow ?? (mac && expected !== "read" ? "background" : "read");
  const after = { front: inFront(), pointer: pointer() };
  const typed = existsSync(personFile) ? readFileSync(personFile, "utf8") : "";
  const untouched = before.front === after.front && before.pointer === after.pointer && typed === "";
  // An attached app may come forward for typing and keys; the person's pointer stays where it is all the same.
  const pointerKept = app === "Foreground mode" || before.pointer === after.pointer;
  const right = ok && pointerKept && (untouched || (how === "foreground" && !coveredChrome)) && (expected === "any" || expected === how || (expected === "background" && how === "brief"));
  rows.push({ app, what, how, worked: ok, untouched, right, detail: detail.replace(/\s+/g, " ").slice(0, 300), before, after });
  console.log(`${right ? "ok  " : "FAIL"} ${app} | ${what} | ${how} | person untouched: ${untouched} | ${detail.replace(/\s+/g, " ").slice(0, 240)}`);
  if (how !== "foreground" && !untouched) console.log(`  moved: ${whatMoved(before, after, typed, since)}`);
  stopForThePerson();
  if (how === "foreground" || !untouched) await personInFront();
}
const must = (condition, message) => { if (!condition) throw new Error(message); };
const FIND = "const lineOf = (list, words) => { const line = list.split('\\n').find((text) => words.test(text)); const number = line && /^\\s*[~+]?\\s*(\\d+)\\s/.exec(line); if (!number) throw new Error('not in the list: ' + words + '\\n' + list.slice(0, 200) + ' ... ' + list.slice(-900)); return Number(number[1]); };";

// ---- the apps

/** The windows a class has on the screen (Linux). */
function windowsOf(name) {
  try { return execFileSync("xdotool", ["search", "--onlyvisible", "--class", name], { encoding: "utf8" }).split("\n").filter(Boolean); } catch { return []; }
}

async function app(label, query, { ready = 0, steps, shows, alone }) {
  console.log(`== ${label}`);
  if (ready) await pause(ready);
  await personInFront();
  const cards = store.cards.length;
  let attached = false;
  await row(label, "attach and read", "read", async () => {
    await js(`globalThis.app = await cua.getApp(${JSON.stringify(query)}); globalThis.list = async () => app.getAXState({ emit: false, disableDiffing: true });`);
    let text = "";
    // An app on a slow machine can be running well before its window is there.
    for (const until = Date.now() + 15000; ; await pause(500)) {
      text = (await js("nodeRepl.write(await list());")).text;
      if (readyToRead(text, label, windows, shows) || Date.now() > until) break;
    }
    must(text.split("\n").length > 3, `almost nothing to read: ${text.slice(0, 200)}`);
    // Only a window of this run is worked in, and only its text is kept.
    if (shows) must(shows.test(text), "another window of that app is in front; nothing was done in it");
    must(readyToRead(text, label, windows, shows), "the test document did not appear in the expected window");
    writeFileSync(path.join(out, `${label.replace(/\W+/g, "-")}.txt`), text);
    attached = true;
    return `${text.split("\n").length} lines`;
  });
  if (!attached) return;
  if (alone) await row(label, "an open app is not started again", "any", async () => { must(alone() === 1, `${alone()} copies are running`); return "one copy"; });
  // The actual Chrome window can take focus after the startup window goes away.
  // Establish the cover for the loaded form, then verify it before measuring.
  if (windows && label === "Chrome" && inFront() !== "Person") await personInFront();
  await row(label, "picture while covered", "read", async () => {
    const { pictures } = await js("await app.getScreenshot();");
    must(pictures.length === 1, "no picture");
    const bytes = Buffer.from(pictures[0].data, "base64");
    writeFileSync(path.join(out, `${label.replace(/\W+/g, "-")}.png`), bytes);
    must(bytes.length > 2000, `an empty picture (${bytes.length} bytes)`);
    return `${bytes.length} bytes`;
  });
  for (const [what, expected, body] of steps) await row(label, what, expected, () => body(label));
  await row(label, "one card for all of it", "any", async () => { must(store.cards.length === cards + 1, `${store.cards.length - cards} cards`); return store.cards.at(-1).id; });
}

const editor = [
  ["type into the text", "background", async () => {
    const { text } = await js(`${FIND} await app.click(lineOf(await list(), /alpha/)); await app.typeText('one '); nodeRepl.write(await list());`);
    must(text.includes("one"), "the text did not arrive");
    return "typed text is there";
  }],
  ["select a word and replace it", "background", async () => {
    const { text } = await js(`${FIND} await app.selectText(lineOf(await list(), /beta/), 'beta'); await app.typeText('gamma'); nodeRepl.write(await list());`);
    must(text.includes("gamma") && !text.includes("beta"), `not replaced: ${text.slice(0, 200)}`);
    return "beta became gamma";
  }],
  ["paste", "background", async () => {
    const { text } = await js("await app.paste(' pasted', { format: 'text' }); nodeRepl.write(await list());");
    must(text.includes("pasted"), "the paste did not arrive");
    return "pasted text is there";
  }],
  ["a shortcut (undo)", "any", async () => {
    const { text } = await js(`const had = await list(); await app.pressKey('${mac ? "super" : "ctrl"}+z'); await new Promise((done) => setTimeout(done, 400)); nodeRepl.write(String(had !== await list()));`);
    must(/true/.test(text), "the text did not change");
    return "the last change is undone";
  }],
];

// An act on an app that has quit since it was read does not open it again. Only what this run started is ended.
const quits = (end, name) => ["the app quits: the next act says so, and nothing is opened", "read", async () => {
  end();
  await pause(2500);
  let said = "";
  try { await js("await app.typeText('late');"); } catch (error) { said = error.message; }
  must(/is not running/.test(said), `the act said: ${said || "nothing"}`);
  await pause(1500);
  const running = await sky.identifyApp(name);
  must(!running?.isRunning, "it was opened again");
  return said;
}];

const web = [
  ["type into a field", "any", async () => {
    const { text } = await js(`${FIND} const name = lineOf(await list(), /(field|entry|area)[^\\n]*Name/); await app.click(name); await app.typeText('Ada'); nodeRepl.write(await list());`);
    must(/Ada/.test(text), "the text did not arrive");
    return "Ada is in the field";
  }],
  ["press a button", "any", async () => {
    const { text } = await js(`${FIND} await app.click(lineOf(await list(), /button Save/)); await new Promise((done) => setTimeout(done, 700)); nodeRepl.write(await list());`);
    must(/saved Ada/.test(text), "the page did not change");
    return "the page says saved Ada";
  }],
  ["select part of a field and type over it", "any", async () => {
    const { text } = await js(`${FIND} await app.selectText(lineOf(await list(), /(field|entry|area)[^\\n]*Name/), 'da'); await app.typeText('nn'); await new Promise((done) => setTimeout(done, 300)); nodeRepl.write(await list());`);
    const field = text.split("\n").find((line) => /(field|entry|area).*Name/.test(line)) ?? "";
    must(/Ann\b/.test(field) && !/Ada/.test(field), `the field says: ${field}`);
    return "Ada became Ann";
  }],
  ["a field that writes capitals gets the text once", "any", async () => {
    const { text } = await js(`${FIND} await app.click(lineOf(await list(), /(field|entry|area)[^\\n]*Capitals/)); await app.typeText('ab'); await new Promise((done) => setTimeout(done, 300)); nodeRepl.write(await list());`);
    const field = text.split("\n").find((line) => /(field|entry|area).*Capitals/.test(line)) ?? "";
    must(/\bAB\b/.test(field), `the field says: ${field}`);
    return `it holds AB${/The field holds "AB" now/.test(text) ? ", and the caption says so" : ""}`;
  }],
  ["scroll a page", "any", async () => {
    const { text } = await js("await app.scroll([300, 300], 'down', 1); await new Promise((done) => setTimeout(done, 700)); nodeRepl.write(await list());");
    must(/scrolled down/.test(text), "the page did not move");
    return "the page says scrolled down";
  }],
  ["a password field is not read", "read", async () => {
    const { text } = await js("nodeRepl.write(await list());");
    must(/Secret/.test(text), "the field is not in the list");
    must(!/dummy123|•{3}/.test(text), "its content is in the list");
    return "listed without its content";
  }],
  ["a password field is not typed into", "any", async () => {
    let said = "";
    try { await js(`${FIND} await app.click(lineOf(await list(), /Secret/)); await app.typeText('more');`); } catch (error) { said = error.message; }
    must(/password field/.test(said), `not refused: ${said}`);
    return "refused";
  }],
];

// The person's own browser, in the guide's words: a tab of the agent's own, and the person's tab as it was.
const ownTab = [
  ["a tab of its own, an address typed and a page read there", "any", async () => {
    const { text } = await js(`${FIND} const wait = (ms) => new Promise((done) => setTimeout(done, ms)); await app.click(lineOf(await list(), /button New Tab/i)); await wait(1200); await app.typeText(${JSON.stringify(`file://${windows ? "/" : ""}${ownPage.replace(/\\/g, "/")}`)}, lineOf(await list(), /(field|entry)[^\\n]*[Aa]ddress/)); await app.pressKey('Return'); await wait(1800); nodeRepl.write(await list());`);
    must(/A page of its own|Press me/.test(text), `its page is not there: ${text.split("\n").filter((line) => /tab|document|web|address/i.test(line)).slice(0, 12).join(" / ")}`);
    must(mac || inFront() === "Person", `${inFront()} stayed in front`);
    return "the page is read in the new tab, and the person's window is in front again";
  }],
  ["press a button in its own tab", "any", async () => {
    const { text } = await js(`${FIND} await app.click(lineOf(await list(), /button Press me/)); await new Promise((done) => setTimeout(done, 700)); nodeRepl.write(await list());`);
    must(/button pressed/.test(text), "the page did not change");
    return "the page changed";
  }],
  ["its tab closed, the person's tab is there as it was", "any", async () => {
    const { text } = await js(`${FIND} const lines = (await list()).split('\\n'); const at = lines.findIndex((line) => /(tab|radio|button)[^\\n]*Own tab/.test(line)); if (at < 0) throw new Error('its tab is not in the list'); await app.click(lineOf(lines.slice(at).join('\\n'), /button Close/)); await new Promise((done) => setTimeout(done, 1200)); nodeRepl.write(await list());`);
    must(/^Window: "OpenSky page/m.test(text), text.slice(0, 200));
    must(!/Own tab/.test(text), "its tab is still open");
    must(/scrolled down/.test(text), "the person's page is not where it was");
    return "only the person's tab is left";
  }],
];
// The person's word about their own browser counts for it as an app, at once and without a card.
const refused = async (label, query) => row(label, "their own browser refused: refused as an app too", "read", async () => {
  const cards = store.cards.length;
  store.set("browser-extension", "refuse");
  const said = [];
  for (const code of [`await cua.getApp(${JSON.stringify(query)})`, "await app.typeText('no')"]) { try { await js(code); said.push(`went through: ${code}`); } catch (error) { said.push(error.message); } }
  store.set("browser-extension", "ask");
  must(said.every((text) => /does not allow you to use/.test(text)), said.join(" / "));
  must(store.cards.length === cards, "a card was shown");
  must(/button Save/.test((await js("nodeRepl.write(await list());")).text), "it does not work again once the refusal is taken back");
  return said[0].slice(0, 80);
});

/** The word that the person has stopped, which comes once, a few seconds after their last key. */
async function hearsFree() {
  for (const until = Date.now() + 15000; Date.now() < until;) { if (told.free.length) return; await pause(200); }
  throw new Error("no word that the person has stopped");
}
// The person works in the browser themselves: the act doesn't go through, the agent is told what to say, and hears when it can go on.
const personAtIt = async (label) => row(label, "the person uses it: the agent is told, and hears when they have stopped", "read", async () => {
  told.busy.length = told.free.length = 0;
  const hands = windows
    ? start("powershell.exe", ["-NoProfile", "-Command", "$s = New-Object -ComObject WScript.Shell; [void]$s.AppActivate('OpenSky page'); while ($true) { $s.SendKeys('{F15}'); Start-Sleep -Milliseconds 150 }"])
    : start("sh", ["-c", "xdotool search --onlyvisible --name '^OpenSky page' windowactivate; while :; do xdotool key F15; sleep 0.15; done"]);
  let said = "it went through";
  try {
    for (const until = Date.now() + 15000; Date.now() < until && !/OpenSky page/.test(inFront());) await pause(200);
    try { await js("await app.typeText('no');"); } catch (error) { said = error.message; }
    must(/is using/.test(said) && told.busy.length === 1, `${said}; the host heard of ${told.busy.length}`);
    must(!told.free.length, "free, while they still use it");
  } finally { hands.kill(); }
  await hearsFree();
  await personInFront();
  must(told.free.length === 1, `heard ${told.free.length} times`);
  return said.slice(0, 90);
});

const folder = [
  ["select a file", "background", async () => {
    const { text } = await js(`${FIND} await app.click(lineOf(await list(), /note(\\.txt)?/)); await new Promise((done) => setTimeout(done, 500)); nodeRepl.write(await list());`);
    must(/selected[^\n]*note|note[^\n]*selected/i.test(text), `not selected: ${text.split("\n").filter((line) => /note/.test(line)).join(" / ")}`);
    return "note is selected";
  }],
];
// Compare the complete lists. Only the failure message is shortened. Match each
// occurrence once so an inserted row doesn't make every later row look changed.
function windowChange(before, after) {
  const old = before.split("\n"), now = after.split("\n");
  function missing(lines, other) {
    const rest = other.slice(), found = [];
    for (let i = 0; i < lines.length && found.length < 2; i++) {
      const at = rest.indexOf(lines[i]);
      if (at < 0) found.push(i);
      else rest.splice(at, 1);
    }
    return found;
  }
  const gone = missing(old, now), added = missing(now, old);
  if (!gone.length && !added.length) { // Only the order changed.
    const at = old.findIndex((line, i) => line !== now[i]);
    gone.push(at);
    added.push(at);
  }
  // Keep both sides in the row's 240-character log entry, including blank lines.
  const limit = Math.min(90, Math.floor(176 / (gone.length + added.length)));
  const changes = [];
  for (let i = 0; i < Math.max(gone.length, added.length); i++) {
    const a = JSON.stringify(old[gone[i]]), b = JSON.stringify(now[added[i]]);
    let start = 0;
    if (a && b && Math.max(a.length, b.length) > limit) {
      while (start < a.length && a[start] === b[start]) start++;
      start = Math.max(0, start - Math.floor(limit / 2));
    }
    const show = (s) => (start ? "…" : "") + s.slice(start, start + limit) + (s.length > start + limit ? "…" : "");
    if (a) changes.push("-L" + (gone[i] + 1) + " " + show(a));
    if (b) changes.push("+L" + (added[i] + 1) + " " + show(b));
  }
  return "the window changed. " + changes.join(" ");
}

/** An act an attached app takes in no way without the person's mouse: refused before anything is done, and the other way is named. */
const refusal = (what, code) => [`${what}: refused, and cua.screen.attach is named`, "read", async (label) => {
  // A page can still be settling from the row before.
  let had = "";
  for (let n = 0; n < 10; n += 1) { const now = (await js("nodeRepl.write(await list());")).text; if (now === had) break; had = now; await pause(500); }
  const document = !windows && !mac && label === "Chrome" && what === "a drag in a page" ? chromePage(latestTree) : null;
  let said = "";
  try { await js(code); } catch (error) { said = error.message; }
  must(/doesn't take .* in the background\. Nothing was done\. `cua\.screen\.attach\(name\)` is the other way/.test(said), `it said: ${said || "nothing"}`);
  const now = (await js("nodeRepl.write(await list());")).text;
  if (document) {
    const after = chromePage(latestTree);
    must(JSON.stringify(after) === JSON.stringify(document), "The Chrome window, tabs, focus or document changed during the refused drag.");
    if (now !== had) console.log("Chrome presentation only:", windowChange(had, now));
  } else if (now !== had) throw new Error(windowChange(had, now));
  return said;
}];
// This file manager leaves its files out of its accessibility tree, so a file is a point in the picture, which only the person's mouse reaches.
const folderByPicture = [
  refusal("a file by its place in the picture", "await app.click([240, 130]);"),
  refusal("a double click there", "await app.click([240, 130], { clickCount: 2 });"),
  refusal("a drag there", "await app.drag([240, 130], [240, 260]);"),
];
const words = [
  ["a double click selects the word", "background", async () => {
    const { text } = await js(`${FIND} await app.click(${JSON.stringify(windows ? [40, 62] : [40, 56])}, { clickCount: 2 }); await app.typeText('first'); nodeRepl.write(await list());`);
    must(/first/.test(text), `not replaced: ${text.slice(0, 300)}`);
    return "the word was typed over";
  }],
];
const says = (what, code, words) => [what, "background", async () => {
  const { text } = await js(`${FIND} ${code} let now = ""; for (let n = 0; n < 6 && !${words}.test(now); n += 1) { await new Promise((done) => setTimeout(done, 500)); now = await list(); } nodeRepl.write(now);`);
  must(words.test(text), `the page did not hear of it; the agent was ${/nothing in its window changed/.test(text) ? "" : "not "}told: ${text.split("\n").filter((line) => /menu asked for|clicked (once|twice)|no clicks yet|scrolled down|at the top|Inspect|Save (page|as)/.test(line)).slice(0, 8).join(" / ")}`);
  return "the page says so";
}];
const onPage = [
  windows ? says("a double click in a page", "await app.click([300, 300], { clickCount: 2 });", /clicked twice/) : refusal("a double click in a page", "await app.click([300, 300], { clickCount: 2 });"),
  refusal("a drag in a page", "await app.drag([300, 300], [380, 340]);"),
  ["back to the top", "background", async () => { const { text } = await js("await app.scroll([300, 300], 'up', 3); await new Promise((done) => setTimeout(done, 700)); nodeRepl.write(await list());"); must(/at the top/.test(text), "the page did not move"); return "the page says at the top"; }],
  says("a right click on a button", "await app.click(lineOf(await list(), /button Save/), { mouseButton: 'right' });", /menu asked for|menu item Inspect/),
  ["the menu closed again with Escape", "any", async () => { await js("await app.pressKey('Escape');"); return "sent"; }],
];

if (windows) start("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, "person.ps1"), personFile]);
else if (mac) {
  execFileSync("swiftc", ["-o", path.join(out, "Person"), path.join(here, "person.swift")]);
  start(path.join(out, "Person"), [personFile]);
} else start("python3", [path.join(here, "person.py"), personFile]);
await pause(5000);
watchFronts();

try {
  if (process.argv.includes("--measure-queue")) {
    const { measureDriverQueue } = await import("../bench/driver-queue.mjs");
    await measureDriverQueue(sky.target + " cursor", () => sky.backend.listApps({ all: true }), () => sky.backend.cursor());
  }
  if (mac) {
    await macApps({ sky, store, js, row, app, must, pause, start, here, out, files, note, page, personFile, FIND, GUIDE_BROWSER, refused, told, hearsFree, steps: { editor, folder, web, ownTab }, only: flag("--only")?.split(",") });
  } else if (windows) {
    start("notepad.exe", [note]);
    await app("Notepad", "notepad", { ready: 3000, steps: [...editor, ...words, quits(() => execFileSync("taskkill", ["/F", "/IM", "notepad.exe"]), "notepad")] });
    start("explorer.exe", [files]);
    await app("File Explorer", "explorer.exe", { ready: 5000, steps: [...folder, refusal("a drag of a file", "await app.drag([240, 200], [240, 320]);")] });
    const profile = (name) => [`--user-data-dir=${path.join(out, name)}`, "--no-first-run", "--no-default-browser-check", `file:///${page.replace(/\\/g, "/")}`];
    start("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", profile("chrome-profile"));
    await app("Chrome", GUIDE_BROWSER, { ready: 9000, steps: [...web, ...ownTab, ...onPage] });
    await personAtIt("Chrome");
    await refused("Chrome", GUIDE_BROWSER);
    start("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", profile("edge-profile"));
    await app("Edge", "Microsoft Edge", { ready: 9000, steps: [...web, ...ownTab, ...onPage] });
  } else {
    start("mousepad", [note]);
    await app("Mousepad", "mousepad", { ready: 3000, steps: [...editor, ...words, quits(() => execFileSync("pkill", ["-x", "mousepad"]), "mousepad")] });
    start("thunar", [files]);
    await app("Thunar", "thunar", { ready: 4000, steps: folderByPicture });
    start("google-chrome", [`--user-data-dir=${path.join(out, "chrome-profile")}`, "--no-first-run", "--no-default-browser-check", `file://${page}`]);
    // A browser is one process with the rest under it, which say their part in `--type=`.
    const browsers = () => execFileSync("ps", ["-eo", "args"], { encoding: "utf8" }).split("\n").filter((line) => /^\/opt\/google\/chrome\/chrome( |$)/.test(line) && !line.includes("--type=")).length;
    // The first start on a fresh machine can take longer than any fixed wait.
    for (const until = Date.now() + 60000; Date.now() < until && !windowsOf("google-chrome").length;) await pause(500);
    await app("Chrome", GUIDE_BROWSER, { ready: 3000, steps: [...web, ...ownTab, ...onPage], alone: browsers });
    await personAtIt("Chrome");
    await refused("Chrome", GUIDE_BROWSER);
  }
  const electron = flag("--electron");
  if (electron && !mac) {
    start(electron, [...(windows ? [] : ["--no-sandbox"]), "--force-renderer-accessibility", out]);
    await app("Electron app", windows ? "electron.exe" : electron, { ready: 8000, steps: [...web, ...onPage] });
  }
  await row("Each app", "its own icon, for the card", "read", async () => {
    const said = [];
    for (const { id } of store.cards.filter((card) => card.kind === "app")) {
      const png = await sky.appIcon(id);
      const picture = png && Buffer.from(png, "base64");
      if (picture) {
        const name = `icon-${path.basename(id).replace(/[^A-Za-z0-9.-]+/g, "_")}.png`;
        writeFileSync(path.join(out, name), picture);
        // Small enough for the run's log, where it can be looked at without fetching the run's files.
        console.log(`@@BEGIN picture ${name} ${picture.length} ${createHash("sha256").update(picture).digest("hex")}\n${png.match(/.{1,3000}/g).map((part) => `@@D ${part}`).join("\n")}\n@@END`);
      }
      // A program built for this run is none that was installed: it may have no icon of its own.
      must(picture ? picture.length <= 48 * 1024 && picture.subarray(1, 4).toString() === "PNG" : /electron/i.test(id), `${id} has no icon`);
      said.push(`${id}: ${picture ? `${picture.readUInt32BE(16)} px, ${picture.length} bytes` : "none"}`);
    }
    return said.join("; ");
  });
  if (!flag("--only") || flag("--only").includes("Foreground")) {
  console.log("== Foreground mode");
  await personInFront();
  await row("Foreground mode", "picture, click and type in what is in front", "foreground", async () => {
    const { text, pictures } = await js("const state = await cua.screen.getState(); await cua.screen.getScreenshot(); nodeRepl.write(state);");
    must(pictures.length === 1, "no picture of the screen");
    writeFileSync(path.join(out, "screen.png"), Buffer.from(pictures[0].data, "base64"));
    must(/In front: /.test(text), text.slice(0, 200));
    const front = await sky.screenFront();
    await js(`await cua.screen.click([${Math.round(front.window.x + front.window.width / 2)}, ${Math.round(front.window.y + front.window.height / 2)}]); await cua.screen.typeText('typed in front');`);
    await pause(600);
    must(readFileSync(personFile, "utf8") === "typed in front", `the box holds: ${readFileSync(personFile, "utf8")}`);
    must(store.cards.filter((card) => card.kind === "foreground").length === 1, "not one foreground card");
    return "the text arrived; one foreground card";
  });
  await row("Foreground mode", "locked area, picture point and reset", "foreground", async () => {
    const { displays, front } = await sky.backend.screenInfo();
    const x = Math.round(front.window.x + front.window.width / 2) + 10;
    const y = Math.round(front.window.y + front.window.height / 2) + 5;
    const index = displays.findIndex((d) => x >= d.x && y >= d.y && x < d.x + d.width && y < d.y + d.height);
    const display = displays[index];
    const area = [x - display.x - 60, y - display.y - 40, 120, 80];
    const first = await js(`await cua.screen.getScreenshot({display:${index},area:[${area}],lock:true})`);
    const next = await js("await cua.screen.getScreenshot()");
    for (const result of [first, next]) {
      must(result.pictures.length === 1 && result.text.includes(`Area [${area}] locked`), "missing locked picture");
      if (!mac) {
        const size = pngSize(Buffer.from(result.pictures[0].data, "base64"));
        must(size.width === 120 && size.height === 80, "incorrect area size");
      }
    }
    const [, w, h, view] = /picture (\d+)x(\d+)\. Points \[x,y,(\d+)\]/.exec(next.text);
    const click = await js(`await cua.screen.click([${w / 2},${h / 2},${view}])`);
    must(!click.pictures.length, "an action sent a picture");
    const cursor = await sky.backend.cursor();
    must(cursor.X === x && cursor.Y === y, "the pointer missed the area centre");
    const reset = await js("await cua.screen.getScreenshot({area:null})");
    must(reset.pictures.length === 1 && reset.text.includes("Area unlocked (reset)"), "lock did not end");
    return `whole ${Buffer.byteLength(reset.pictures[0].data, "base64")} bytes, area ${w}x${h} ${Buffer.byteLength(next.pictures[0].data, "base64")} bytes, centre hit`;
  });
  await row("Foreground mode", "Stop during a drag releases before the destination", "foreground", async () => {
    const front = await sky.screenFront();
    const x = Math.round(front.window.x + front.window.width / 2) - 60;
    const y = Math.round(front.window.y + front.window.height / 2);
    const toX = x + 120;
    const drag = sky.backend.screenInput({ kind: "drag", app: front, x, y, toX, toY: y });
    await Promise.all([drag, pause(110).then(() => sky.backend.stopActs())]);
    const cursor = await sky.backend.cursor();
    must(cursor.X >= x && cursor.X < toX && cursor.Y === y, `drag ended at ${cursor.X},${cursor.Y} instead of stopping short`);
    return `from ${x} towards ${toX}, stopped at ${cursor.X}`;
  });
  for (const [what, code] of [["a long text", "await cua.screen.typeText('x'.repeat(4000));"], ["a key held for nine seconds", "await cua.screen.pressKey('x', { durationMs: 9000 }); await cua.screen.typeText('after');"]]) {
    await row("Foreground mode", `Stop in the middle of ${what}`, "foreground", async () => {
      const id = seq + 1;
      void request("tools/call", { name: "js", arguments: { code, timeout_ms: 90000 }, _meta: { "moss/session": "proof" } });
      await pause(1500);
      const began = Date.now();
      send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "cancelled" } });
      const { text } = await js("nodeRepl.write('next');");
      const took = Date.now() - began;
      must(/next/.test(text) && took < 4000, `the next call came after ${took} ms`);
      const held = readFileSync(personFile, "utf8");
      await pause(1500);
      const later = readFileSync(personFile, "utf8");
      // The box writes itself down a moment after a key.
      must(later.length - held.length < 60 && later.length < 2000 && !later.includes("after"), `the box went from ${held.length} to ${later.length} characters`);
      await pause(1000);
      must(readFileSync(personFile, "utf8").length === later.length, "it went on afterwards");
      return `the next call after ${took} ms; the box holds ${later.length} characters`;
    });
  }
  }
} catch (error) {
  console.log(`\n${error.message}`);
  rows.push({ app: "The run", what: "to its end", how: "read", worked: false, untouched: true, right: false, detail: error.message });
} finally {
  const failed = rows.filter((item) => !item.right);
  const table = ["| App | What | Reached it in the | Person untouched | Result |", "|---|---|---|---|---|",
    ...rows.map((item) => `| ${item.app} | ${item.what} | ${{ read: "background (read)", brief: "background, came forward for a moment" }[item.how] ?? item.how} | ${item.how === "foreground" ? "-" : item.untouched ? "yes" : "NO"} | ${item.right ? "works" : "FAILED"}: ${item.detail.replace(/\|/g, "/").slice(0, 160)} |`)].join("\n");
  writeFileSync(path.join(out, "proof.md"), `${table}\n`);
  writeFileSync(path.join(out, "proof.json"), JSON.stringify(rows, null, 2));
  console.log(`\n${table}\n\n${rows.length - failed.length} of ${rows.length} rows as expected`);
  await sky.backend.close();
  for (const child of children) { try { child.kill(); } catch { /* already gone */ } }
  process.exit(failed.length ? 1 : 0);
}
