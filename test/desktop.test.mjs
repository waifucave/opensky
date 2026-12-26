// MOSS mode on Windows and Linux: the words fit the system, and a computer where apps can't be used says why in one line while browser
// tabs go on. The drivers themselves are proved on real windows (scripts/desktop-proof.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { guardReady } from "../src/backends/desktop.mjs";
import { DriverClient } from "../src/backends/driver-client.mjs";
import { linuxNotReady } from "../src/backends/linux.mjs";
import { windowsNotReady } from "../src/backends/windows.mjs";
import { SkyError } from "../src/errors.mjs";
import { HOST_MOSS, MOSS_SERVER_INSTRUCTIONS, guideFor } from "../src/repl/moss.mjs";
import { listedTools } from "../src/repl/server.mjs";
import { forSystem } from "../src/repl/text.mjs";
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

test("the Windows Chrome proof waits for its own form even when startup has a nonempty list", () => {
  const opening = 'Window: "Google Chrome", App: chrome.exe.\n0 window Google Chrome\n  1 pane Sign in to Chrome\n  2 pane\n  3 pane';
  const page = 'Window: "OpenSky page - Google Chrome", App: chrome.exe.\n0 window OpenSky page\n  1 text field Name\n  2 button Save';
  assert.equal(readyToRead(opening, "Chrome", true), false);
  assert.equal(readyToRead(page.replace("button Save", "pane"), "Chrome", true), false);
  assert.equal(readyToRead(page, "Chrome", true), true);
  assert.equal(readyToRead(page, "Chrome", true, /wrong window/), false);
});
