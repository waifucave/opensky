// MOSS mode on Windows and Linux: the words fit the system, and a computer where apps can't be used says why in one line while browser
// tabs go on. The drivers themselves are proved on real windows (scripts/desktop-proof.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { guardReady } from "../src/backends/desktop.mjs";
import { DriverClient } from "../src/backends/driver-client.mjs";
import { linuxNotReady } from "../src/backends/linux.mjs";
import { createWindowsBackend, windowsNotReady } from "../src/backends/windows.mjs";
import { SkyError } from "../src/errors.mjs";
import { HOST_MOSS, MOSS_SERVER_INSTRUCTIONS, guideFor } from "../src/repl/moss.mjs";
import { attachMcp, createFrameParser, encodeMessage, listedTools } from "../src/repl/server.mjs";
import { forSystem } from "../src/repl/text.mjs";
import { Sky } from "../src/sky.mjs";
import { readyToRead } from "../scripts/desktop-proof/ready.mjs";

test("Stop releases a drag where it is and cuts off a long wheel turn", { skip: process.platform === "win32" }, () => {
  execFileSync("python3", ["test/fixtures/stop-gestures.py"]);
});

test("Stop releases a drag where it is and cuts off a long wheel turn", { skip: process.platform === "win32" }, () => {
  execFileSync("python3", ["test/fixtures/stop-gestures.py"]);
});

test("the sign keeps to the newest word and to one owner, and its Stop ends that one's act alone", { skip: process.platform === "win32" }, () => {
  execFileSync("python3", ["test/fixtures/sign.py"]);
});

test("on Windows and Linux nothing a bot reads names a Mac or its Command key; on a Mac the words are as they were", () => {
  for (const target of ["windows", "linux"]) {
    const said = [forSystem(MOSS_SERVER_INSTRUCTIONS, target), forSystem(guideFor(HOST_MOSS, { access: true, modules: false }), target), JSON.stringify(listedTools(HOST_MOSS, false, true, false, target))].join("\n");
    assert.doesNotMatch(said, /\bMac\b|macOS|super\+|bundle id/);
    assert.match(said, /Apps on this computer/);
    assert.match(said, /ctrl\+c/);
    assert.match(said, /never use the person's mouse: one the app doesn't take there is refused, with nothing done/);
    assert.match(said, target === "windows" ? /cua\.getApp\(\\?"Notepad/ : /cua\.getApp\(\\?"Files/);
    for (const text of Object.values(listedTools(HOST_MOSS, false, true, false, target)[0]._meta["moss/descriptionByLevel"])) assert.ok(text.length < 8192, `${target}: ${text.length}`);
  }
  assert.equal(forSystem(MOSS_SERVER_INSTRUCTIONS, "macos"), MOSS_SERVER_INSTRUCTIONS);
  assert.equal(guideFor(HOST_MOSS, {}), forSystem(guideFor(HOST_MOSS, {}), "macos"));
});

function driver(pings) {
  const calls = [];
  return { calls, async request(cmd) { calls.push(cmd); if (cmd !== "ping") return { ok: true }; const p = pings.length > 1 ? pings.shift() : pings[0]; if (p instanceof Error) throw p; return p; } };
}

test("Linux: what is missing is said in one line, asked again each time, and once it is there apps work", async () => {
  const yes = { atspi: true, display: ":0", wayland: false };
  const client = guardReady(driver([{ ...yes, atspi: false }, { ...yes, display: "" }, yes]), linuxNotReady);
  await assert.rejects(client.request("list_apps"), (e) => e.code === "apps_unavailable" && /python3-gi gir1\.2-atspi-2\.0 gir1\.2-gtk-3\.0/.test(e.message) && /Browser tabs work\.$/.test(e.message));
  await assert.rejects(client.request("list_apps"), /this session has no desktop\. Nothing was done\. Browser tabs work\.$/);
  assert.deepEqual(await client.request("list_apps"), { ok: true });
  await client.request("tree");
  assert.deepEqual(client.calls, ["ping", "ping", "ping", "list_apps", "tree"], "not asked again once it can");
  assert.equal(linuxNotReady({ atspi: true, display: "", wayland: true }), null, "a Wayland session reads and presses through accessibility");
});

test("a driver whose program isn't there: one line for the call, and the server goes on", async () => {
  const client = guardReady(new DriverClient("opensky-no-such-program", []), linuxNotReady);
  for (let i = 0; i < 2; i += 1) await assert.rejects(client.request("list_apps"), /^SkyError: Apps can't be used on this computer yet: OpenSky needs Python 3 \(python3\)\. Nothing was done\. Browser tabs work\.$/);
});

test("Linux: a host that runs as a service gets the desktop from the person's service manager, also when it starts later", { skip: process.platform === "win32" }, async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "osd-"));
  const told = path.join(folder, "environment");
  const manager = path.join(folder, "systemctl");
  writeFileSync(manager, `#!/bin/sh\n[ "$1 $2" = "--user show-environment" ] && cat "${told}"\n`);
  chmodSync(manager, 0o755);
  writeFileSync(told, "HOME=/home/a\nLANG=C\n");
  const driver = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drivers/linux/driver.py");
  const before = { ...process.env };
  for (const name of ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"]) delete process.env[name];
  process.env.PATH = `${folder}${path.delimiter}${process.env.PATH}`;
  const client = new DriverClient("python3", ["-u", driver]);
  try {
    assert.equal((await client.request("ping")).display, "");
    writeFileSync(told, "HOME=/home/a\nDISPLAY=:77\nXAUTHORITY=/run/user/1000/auth\n");
    assert.equal((await client.request("ping")).display, ":77");
    writeFileSync(told, "DISPLAY=:78\n");
    assert.equal((await client.request("ping")).display, ":77", "once joined, it stays");
  } finally {
    await client.close();
    Object.assign(process.env, before);
    rmSync(folder, { recursive: true, force: true });
  }
});

test("Linux: a program's name means the app itself, not its settings; each entry's own name means that entry", { skip: process.platform === "win32" }, async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "osd-"));
  const entries = path.join(folder, ".local/share/applications");
  mkdirSync(entries, { recursive: true });
  const picture = (name) => { const file = path.join(folder, name); writeFileSync(file, Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(name)])); return file; };
  const entry = (id, name, exec, icon) => writeFileSync(path.join(entries, `${id}.desktop`), `[Desktop Entry]\nType=Application\nName=${name}\nExec=${exec}\nIcon=${icon}\n`);
  entry("org.example.pad-settings", "Pad Settings", "examplepad --preferences", picture("settings.png"));
  entry("org.example.pad", "Text Pad", "examplepad %U", picture("pad.png"));
  const home = process.env.HOME;
  process.env.HOME = folder;
  const client = new DriverClient("python3", ["-u", path.join(path.dirname(fileURLToPath(import.meta.url)), "../drivers/linux/driver.py")]);
  try {
    const icon = async (query) => Buffer.from((await client.request("app_icon", { query })).png ?? "", "base64").subarray(8).toString();
    assert.deepEqual([await icon("examplepad"), await icon("Text Pad"), await icon("org.example.pad"), await icon("Pad Settings")], ["pad.png", "pad.png", "pad.png", "settings.png"]);
  } finally {
    await client.close();
    process.env.HOME = home;
    rmSync(folder, { recursive: true, force: true });
  }
});

test("Windows: a driver that can't start says so with PowerShell's own words", () => {
  assert.equal(windowsNotReady({ platform: "windows" }), null);
  assert.match(windowsNotReady(undefined, new SkyError("driver_exited", "Driver exited (1): running scripts\n is disabled")), /^Apps can't be used on this computer: OpenSky's driver did not start in Windows PowerShell \(Driver exited \(1\): running scripts is disabled\)\.$/);
});

/** A Windows driver in memory whose answers take as long as `ms` says, and OpenSky's server on it. */
async function served(ms, run) {
  const asked = [];
  const client = {
    connected: false,
    async request(cmd) {
      asked.push(cmd);
      client.connected = true;
      await new Promise((resolve) => setTimeout(resolve, ms[cmd] ?? 0));
      return cmd === "ping" ? { platform: "windows" } : {};
    },
    async close() { asked.push("closed"); client.connected = false; },
  };
  const input = new PassThrough(), output = new PassThrough(), replies = new Map();
  const parser = createFrameParser((message) => replies.get(message.id)?.(message));
  output.on("data", (chunk) => parser(chunk));
  const mcp = await attachMcp({ input, output, sky: new Sky(createWindowsBackend({ client })), host: HOST_MOSS });
  let seq = 0;
  const request = (method, params) => new Promise((resolve) => { const id = `r${++seq}`; replies.set(id, resolve); input.write(encodeMessage({ jsonrpc: "2.0", id, method, params })); });
  const js = async (code) => (await request("tools/call", { name: "js", arguments: { code, timeout_ms: 800 } })).result.content.map((item) => item.text).join("\n");
  try { await run({ client, asked, request, js }); } finally { mcp.close(); }
}

test("a driver's start doesn't count against the call that waits for it, also when it has to start again; the app's own work does", async () => {
  await served({ ping: 1200 }, async ({ client, asked, js }) => {
    assert.match(await js("await cua.getApp('Nothing')"), /Invalid app: Nothing/);
    client.connected = false;
    assert.match(await js("await cua.getApp('Nothing')"), /Invalid app: Nothing/);
    assert.equal(asked.filter((cmd) => cmd === "ping").length, 2);
  });
  await served({ identify_app: 1200, lookup_running: 1200 }, async ({ js }) => assert.match(await js("await cua.getApp('Nothing')"), /js execution timed out/));
});

test("the driver starts once with the first list of tools; it ends if nobody needed it, and a call that comes meanwhile uses it", async () => {
  await served({ ping: 300 }, async ({ asked, request, js }) => {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
    assert.deepEqual(asked, []);
    assert.ok((await request("tools/list")).result.tools.length);
    assert.deepEqual(asked, ["ping"], "the list doesn't wait for it");
    await new Promise((resolve) => setTimeout(resolve, 500));
    await request("tools/list");
    assert.deepEqual(asked, ["ping", "closed"]);
    assert.match(await js("await cua.getApp('Nothing')"), /Invalid app: Nothing/);
    assert.equal(asked[2], "ping");
  });
  await served({ ping: 300 }, async ({ asked, request, js }) => {
    await request("tools/list");
    assert.match(await js("await cua.getApp('Nothing')"), /Invalid app: Nothing/);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(!asked.includes("closed"), asked.join(" "));
  });
});

test("a start ahead that fails is told to the call that needs an app, and the server goes on", async () => {
  const backend = createWindowsBackend({ client: new DriverClient("opensky-no-such-program", []) });
  await backend.startAhead();
  await assert.rejects(backend.listApps(), /Apps can't be used on this computer: OpenSky's driver did not start/);
});

test("a driver that was let go ends its own requests, and none of the next one's", async () => {
  // Answers after a moment, so that the first one's end comes while the second one works.
  const program = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => { const { id, cmd } = JSON.parse(line); if (cmd === "ping") setTimeout(() => console.log(JSON.stringify({ id, ok: true, result: { pid: process.pid } })), 300); });`;
  const client = new DriverClient(process.execPath, ["-e", program]);
  try {
    const first = await client.request("ping");
    const left = assert.rejects(client.request("never answered"), (error) => error.code === "driver_exited");
    await client.close();
    const next = await client.request("ping");
    await left;
    assert.notEqual(next.pid, first.pid);
  } finally { await client.close(); }
});

test("Windows: the driver is compiled and answers, ahead of a call and after it was let go", { skip: process.platform !== "win32", timeout: 60000 }, async () => {
  const backend = createWindowsBackend();
  try {
    await backend.startAhead();
    assert.deepEqual(await backend.doctor(), { platform: "windows" });
    assert.ok(Array.isArray(await backend.listApps()));
  } finally { await backend.close(); }
});

test("the Windows Chrome proof waits for its own form even when startup has a nonempty list", () => {
  const opening = 'Window: "Google Chrome", App: chrome.exe.\n0 window Google Chrome\n  1 pane Sign in to Chrome\n  2 pane\n  3 pane';
  const page = 'Window: "OpenSky page - Google Chrome", App: chrome.exe.\n0 window OpenSky page\n  1 text field Name\n  2 button Save';
  assert.equal(readyToRead(opening, "Chrome", true), false);
  assert.equal(readyToRead(page.replace("button Save", "pane"), "Chrome", true), false);
  assert.equal(readyToRead(page, "Chrome", true), true);
  assert.equal(readyToRead(page, "Chrome", true, /wrong window/), false);
});

test("Windows: files and a formatted text the person had copied come back whole after a paste", { skip: process.platform !== "win32", timeout: 120000 }, async () => {
  const { spawnSync } = await import("node:child_process");
  const shell = (code) => {
    const done = spawnSync("powershell.exe", ["-NoProfile", "-STA", "-Command", `Add-Type -AssemblyName System.Windows.Forms; ${code}`], { encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  const file = fileURLToPath(import.meta.url);
  const backend = createWindowsBackend();
  try {
    for (const [copy, look, kept] of [
      [`Set-Clipboard -LiteralPath '${file}'`, "(Get-Clipboard -Format FileDropList).FullName", file],
      ["$d = New-Object System.Windows.Forms.DataObject; $d.SetData('Rich Text Format', '{\\rtf1 kept}'); $d.SetData('UnicodeText', 'kept'); [System.Windows.Forms.Clipboard]::SetDataObject($d, $true)", "[System.Windows.Forms.Clipboard]::GetText('Rtf') + '|' + [System.Windows.Forms.Clipboard]::GetText()", "{\\rtf1 kept}|kept"],
    ]) {
      shell(copy);
      const saved = await backend.clipboardGet();
      await backend.clipboardSet({ text: "from the script", format: "text" });
      assert.equal(shell("[System.Windows.Forms.Clipboard]::GetText()"), "from the script");
      assert.equal((await backend.clipboardSet({ ...JSON.parse(JSON.stringify(saved)), over: "from the script" })).put, "whole");
      assert.equal(shell(look), kept);
    }
    // Something copied meanwhile stays; and a driver that no longer has what there was puts its text back.
    const saved = await backend.clipboardGet();
    await backend.clipboardSet({ text: "from the script", format: "text" });
    shell("Set-Clipboard newer");
    assert.equal((await backend.clipboardSet({ ...saved, over: "from the script" })).put, "newer");
    assert.equal(shell("[System.Windows.Forms.Clipboard]::GetText()"), "newer");
    const next = createWindowsBackend();
    try { assert.equal((await next.clipboardSet({ kept: 1, text: "its text", rich: true, over: "newer" })).put, "part"); } finally { await next.close(); }
    assert.equal(shell("[System.Windows.Forms.Clipboard]::GetText()"), "its text");
    // The script's words written there anew by a program are still the script's; with more to them they are somebody's copy, and that is said.
    for (const [anew, put, look, then] of [
      ["Set-Clipboard 'from the script'", "whole", "[System.Windows.Forms.Clipboard]::GetText()", "its text"],
      ["$d = New-Object System.Windows.Forms.DataObject; $d.SetData('Rich Text Format', '{\\rtf1 anew}'); $d.SetData('UnicodeText', 'from the script'); [System.Windows.Forms.Clipboard]::SetDataObject($d, $true)", "left", "[System.Windows.Forms.Clipboard]::GetText('Rtf')", "{\\rtf1 anew}"],
    ]) {
      const again = await backend.clipboardGet();
      await backend.clipboardSet({ text: "from the script", format: "text" });
      shell(anew);
      assert.equal((await backend.clipboardSet({ ...again, over: "from the script" })).put, put);
      assert.equal(shell(look), then);
    }
    // A clipboard with a drawing alone, which can't be kept: the paste is refused and the drawing stays.
    shell(`Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool OpenClipboard(IntPtr w); [DllImport("user32.dll")] public static extern bool EmptyClipboard(); [DllImport("user32.dll")] public static extern IntPtr SetClipboardData(uint f, IntPtr h); [DllImport("user32.dll")] public static extern bool CloseClipboard(); [DllImport("gdi32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateEnhMetaFileW(IntPtr d, string f, IntPtr r, string t); [DllImport("gdi32.dll")] public static extern IntPtr CloseEnhMetaFile(IntPtr d);'; [void][W.U]::OpenClipboard([IntPtr]::Zero); [void][W.U]::EmptyClipboard(); [void][W.U]::SetClipboardData(14, [W.U]::CloseEnhMetaFile([W.U]::CreateEnhMetaFileW([IntPtr]::Zero, $null, [IntPtr]::Zero, $null))); [void][W.U]::CloseClipboard()`);
    await assert.rejects(backend.clipboardGet(), { code: "clipboard_unavailable" });
    assert.match(shell("[System.Windows.Forms.Clipboard]::GetDataObject().GetFormats($false) -join ','"), /EnhancedMetafile/);
  } finally { await backend.close(); }
});

test("Windows: a number stays with its element when the window moved and a point was clicked meanwhile", { skip: process.platform !== "win32", timeout: 120000 }, async () => {
  const { spawn } = await import("node:child_process");
  const { existsSync, readFileSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(tmpdir(), "opensky-numbers-"));
  const at = (name) => path.join(dir, name);
  // A window with one button. Once `go` is there another one comes in before it, and the window moves.
  writeFileSync(at("numbers.cs"), `using System; using System.IO; using System.Windows.Forms; using System.Drawing;
static class Program {
  static string dir = AppDomain.CurrentDomain.BaseDirectory;
  static Button Add(Form form, string name, int y) { var b = new Button { Text = name, Left = 20, Top = y, Width = 120, Height = 30 }; b.Click += (s, e) => File.AppendAllText(dir + "pressed", name + " "); form.Controls.Add(b); return b; }
  [STAThread] static void Main() {
    var form = new Form { Text = "Numbers", StartPosition = FormStartPosition.Manual, Location = new Point(80, 80), Size = new Size(360, 240) };
    Add(form, "Save", 20);
    var timer = new Timer { Interval = 100 };
    timer.Tick += (s, e) => { if (!File.Exists(dir + "go")) return; timer.Stop(); form.Controls.SetChildIndex(Add(form, "Delete", 70), 0); form.Left += 60; File.WriteAllText(dir + "moved", ""); };
    timer.Start();
    Application.Run(form);
  }
}`);
  execFileSync("powershell.exe", ["-NoProfile", "-Command", `Add-Type -Path '${at("numbers.cs")}' -ReferencedAssemblies System.Windows.Forms, System.Drawing -OutputType WindowsApplication -OutputAssembly '${at("opensky-numbers.exe")}'`]);
  const program = spawn(at("opensky-numbers.exe"), { stdio: "ignore" });
  const until = async (done) => { for (let n = 0; n < 200 && !(await done()); n += 1) await new Promise((resolve) => setTimeout(resolve, 100)); };
  const backend = createWindowsBackend();
  try {
    let app = null;
    await until(async () => (app = await backend.lookupRunning("opensky-numbers.exe")));
    const sky = new Sky(backend);
    const { text } = await sky.get_app_state({ app: app.id, capture: false });
    const save = Number(/(\d+) button "?Save/.exec(text)?.[1]);
    assert.ok(Number.isInteger(save), text);
    writeFileSync(at("go"), "");
    await until(() => existsSync(at("moved")));
    // Nothing lies at that point: the driver looks what is there, and refuses.
    await assert.rejects(sky.click({ app: app.id, x: 300, y: 200 }), { code: "no_background_way" });
    await sky.click({ app: app.id, element_index: save });
    await until(() => existsSync(at("pressed")));
    assert.equal(readFileSync(at("pressed"), "utf8").trim(), "Save");
  } finally {
    await backend.close();
    program.kill();
    await new Promise((resolve) => setTimeout(resolve, 500));
    rmSync(dir, { recursive: true, force: true });
  }
});
