// Which ordinary apps take a click, a right or double click, a wheel turn and a drag that are sent to their window as events (X11) or messages (Windows), with
// the pointer left where it is and another window in front. Nothing here passes or fails: the table says what each app did. A runner only.
//   node scripts/without-pointer/measure.mjs <folder> --electron <electron program>
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSky } from "../../src/sky.mjs";

if (process.env.GITHUB_ACTIONS !== "true") throw new Error("this opens windows: a runner only");
const here = path.dirname(fileURLToPath(import.meta.url)), proof = path.join(here, "../desktop-proof");
const windows = process.platform === "win32", out = path.resolve(process.argv[2]), electron = process.argv[process.argv.indexOf("--electron") + 1];
const files = path.join(out, "files");
mkdirSync(files, { recursive: true });
for (let n = 0; n < 60; n += 1) writeFileSync(path.join(files, `file-${String(n).padStart(2, "0")}.txt`), "x\n");
const note = path.join(out, "note.txt"), page = path.join(out, "page.html"), personFile = path.join(out, "person.txt");
writeFileSync(note, `alpha beta gamma delta\n${Array.from({ length: 300 }, (_, n) => `line ${n}`).join("\n")}\n`);
copyFileSync(path.join(here, "page.html"), page);
copyFileSync(path.join(proof, "electron-main.cjs"), path.join(out, "main.cjs"));
writeFileSync(path.join(out, "package.json"), JSON.stringify({ name: "opensky-page", version: "1.0.0", main: "main.cjs" }));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const run = (program, ...args) => execFileSync(program, args.map(String), { encoding: "utf8", timeout: 30000 }).trim();
const start = (program, ...args) => { const child = spawn(program, args, { stdio: "ignore", detached: !windows }); child.on("error", (error) => console.log(`did not start ${program}: ${error.message}`)); return child; };
const tool = windows ? path.join(out, "send.exe") : null;
if (windows) run("C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe", "/nologo", `/out:${tool}`, path.join(here, "send.cs"));
const send = (...args) => JSON.parse(windows ? run(tool, ...args) : run("python3", path.join(here, "send.py"), ...args));

const find = (title) => { try { return windows ? send("find", title).window : Number(run("xdotool", "search", "--onlyvisible", "--name", title).split("\n").at(-1)); } catch { return 0; } };
const front = () => (windows ? send("state", find("Person")).front : run("xdotool", "getactivewindow", "getwindowname"));
const pointer = () => (windows ? send("state", find("Person")).pointer : run("xdotool", "getmouselocation").split(" ").slice(0, 2).join(" "));
async function personInFront() {
  if (windows) run("powershell.exe", "-NoProfile", "-Command", "$s = New-Object -ComObject WScript.Shell; [void]$s.AppActivate('Person')");
  else run("xdotool", "search", "--name", "^Person$", "windowactivate", "--sync");
  await pause(700);
}

const sky = await createSky({ captureRoot: path.join(out, "shots") });
const rows = [];
async function measure(label, title, query, where, acts) {
  let window = 0;
  for (let n = 0; n < 80 && !window; n += 1) { await pause(500); window = find(title); }
  await pause(4000);
  if (!window) { rows.push({ App: label, Act: "all", "What it did": "no window" }); return; }
  let list = "", frame = { x: 0, y: 0 };
  if (query) { try { const state = await sky.get_app_state({ app: query, showBounds: true, disableDiff: true }); list = state.text; frame = state.snapshot?.window ?? frame; } catch (error) { console.log(`${label}: ${error.message}`); } }
  console.log(`== ${label}\n${list.split("\n").slice(0, 60).join("\n").slice(0, 6000)}`);
  const look = () => {
    if (windows) { const { front: _, pointer: __, ...rest } = send("state", window); return rest; }
    return { title: run("xdotool", "getwindowname", window), ...send("state", run("xdotool", "getwindowpid", window)) };
  };
  const chosen = async () => (query ? (await sky.get_app_state({ app: query, disableDiff: true, capture: false })).text.split("\n").filter((line) => /selected|status bar|item.*selected/i.test(line)).slice(0, 4).join(" / ").trim().slice(0, 200) : "");
  for (const act of acts) {
    for (const way of windows ? ["inner", "top"] : [""]) {
      await personInFront();
      const row = { App: label, Act: act, "Sent to": way };
      rows.push(row);
      try {
        const [x, y, toX, toY] = where(list, act);
        row.At = `${x},${y}`;
        const before = { ...look(), chosen: await chosen() }, at = pointer();
        // Windows takes places on the screen, X11 places in the window.
        const origin = windows ? originOf(window) : [0, 0];
        const sent = send(act === "item" ? "drag" : act, window, ...(windows ? [way] : []), x + origin[0], y + origin[1], ...(act === "drag" || act === "item" ? [toX + origin[0], toY + origin[1]] : []));
        await pause(900);
        const seen = { front: front(), pointer: pointer() };
        const after = { ...look(), chosen: await chosen() };
        const did = Object.keys(after).filter((key) => JSON.stringify(after[key]) !== JSON.stringify(before[key])).map((key) => `${key}: ${JSON.stringify(before[key])} -> ${JSON.stringify(after[key])}`).join("; ");
        Object.assign(row, { "Sent to": sent.class ?? (sent.innermost ? "a window inside" : "the window"), "What it did": did || "nothing", "In front": seen.front, "The person's box": readFileSync(personFile, "utf8"), "The pointer": seen.pointer === at ? "as it was" : `${at} -> ${seen.pointer}` });
      } catch (error) { row["What it did"] = `failed: ${error.message.split("\n")[0].slice(0, 200)}`; }
      console.log(JSON.stringify(row));
    }
  }
}
function originOf(window) { const [x, y] = run("powershell.exe", "-NoProfile", "-Command", `Add-Type -Name R -Namespace P -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr h, int[] r);'; [void][P.R]::SetProcessDPIAware(); $r = New-Object int[] 4; [void][P.R]::GetWindowRect([IntPtr]${window}, $r); "$($r[0]),$($r[1])"`).split(",").map(Number); return [x, y]; }

if (windows) start("powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(proof, "person.ps1"), personFile);
else start("python3", path.join(proof, "person.py"), personFile);
await pause(5000);
// The person's pointer rests on their box: what a system's drag and drop lets go of would land there.
if (windows) run("powershell.exe", "-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.Cursor]::Position = New-Object Drawing.Point 650, 480");
else run("xdotool", "search", "--name", "^Person$", "mousemove", "--window", "%1", "200", "80");
const every = ["click", "double", "wheel", "drag", "right"], inPage = ["click", "double", "wheel", "drag", "item", "right"];
const inText = (list) => { const n = /(text entry area|document Text Editor)[^]*?bounds=(-?[\d.]+),(-?[\d.]+),([\d.]+),([\d.]+)/.exec(list); const [x, y] = n ? [Number(n[2]), Number(n[3])] : [10, 60]; return [x + 60, y + 10, x + 140, y + 10]; };
const onFile = (list) => { const n = /file-01[^\n]*bounds=(-?[\d.]+),(-?[\d.]+),([\d.]+),([\d.]+)/.exec(list); return n ? [Number(n[1]) + 30, Number(n[2]) + Number(n[4]) / 2, Number(n[1]) + 60, Number(n[2]) + 90] : [240, 130, 270, 230]; };
const onPage = (_, act) => (act === "item" ? [600, 330, 500, 450] : [300, 330, 400, 380]);
const profile = (name) => [`--user-data-dir=${path.join(out, name)}`, "--no-first-run", "--no-default-browser-check", `file://${windows ? "/" : ""}${page.replace(/\\/g, "/")}`];
try {
  if (windows) {
    start("notepad.exe", note);
    await measure("Notepad", "note", "notepad", inText, every);
    start("explorer.exe", files);
    await measure("File Explorer", "files", "explorer.exe", onFile, ["click", "double", "wheel", "right", "drag"]);
    const chrome = start("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", ...profile("chrome-profile"));
    await measure("Chrome", "Measure", null, onPage, inPage);
    chrome.kill();
    await pause(3000);
    const edge = start("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", ...profile("edge-profile"));
    await measure("Edge", "Measure", null, onPage, inPage);
    edge.kill();
    await pause(3000);
    start(electron, out);
    await measure("Electron app", "Measure", null, onPage, inPage);
  } else {
    start("mousepad", note);
    await measure("Mousepad", "note.txt", "mousepad", inText, every);
    start("thunar", files);
    await measure("Thunar", "files", "thunar", onFile, every);
    const chrome = start("google-chrome", ...profile("chrome-profile"));
    await measure("Chrome", "Measure", null, onPage, inPage);
    try { process.kill(-chrome.pid); } catch { /* gone */ }
    await pause(3000);
    start(electron, "--no-sandbox", out);
    await measure("Electron app", "Measure", null, onPage, inPage);
  }
} finally {
  const names = ["App", "Act", "At", "Sent to", "What it did", "In front", "The person's box", "The pointer"];
  const text = [`| ${names.join(" | ")} |`, `|${"---|".repeat(names.length)}`, ...rows.map((row) => `| ${names.map((name) => String(row[name] ?? "").replace(/\|/g, "/").slice(0, 400)).join(" | ")} |`)].join("\n");
  console.log(`\n${text}`);
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`, { flag: "a" });
  await sky.backend.close();
}
process.exit(0);
