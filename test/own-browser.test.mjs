// The person's own browser, connected through its extension: the host MOSS puts in place, the server that waits for it, and what an
// agent and MOSS hear of it. The extension here is a stand-in that speaks as the real one does.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ACCESS_META, CONNECTED_NOTICE } from "../src/access.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { ExtensionClient } from "../src/browser/extension-client.mjs";
import { CHROME_STORE_ORIGIN } from "../src/browser/host-manifest.mjs";
import { createFrameParser as nativeFrames, encodeFrame } from "../src/browser/native-frame.mjs";
import { meetingPath } from "../src/browser/paths.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { Sky } from "../src/sky.mjs";

const hostScript = fileURLToPath(new URL("../src/browser/native-host.mjs", import.meta.url));
const until = async (what, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (what()) return; await new Promise((resolve) => setTimeout(resolve, 20)); }
  throw new Error("it did not come");
};

test("a connected browser is there for the agent, MOSS hears of it, and both hear when it goes", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "osky-own-"));
  const socketPath = path.join(folder, "browser.sock");
  const link = new ExtensionClient({ socketPath });
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = new Map();
  const heard = [];
  output.on("data", createFrameParser(async (message) => {
    if (message.method === CONNECTED_NOTICE) heard.push(message.params._meta[ACCESS_META]);
    replies.get(message.id)?.(message);
  }));
  const attached = await attachMcp({ input, output, host: "moss", sky: new Sky(createMemoryBackend(), { sleep: async () => {} }), extensionLink: link });
  let seq = 0;
  const request = (method, params) => new Promise((resolve) => { replies.set(++seq, resolve); input.write(encodeMessage({ jsonrpc: "2.0", id: seq, method, params })); });
  const js = async (code) => (await request("tools/call", { name: "js", arguments: { code }, _meta: { "moss/session": "s1" } })).result.content.map((item) => item.text ?? "").join("\n");
  // Both lists an agent can ask for say the same.
  const names = async () => {
    const [, listed, state] = (await js("const ids = (all) => all.map((b) => b.id).join(); nodeRepl.write('has: ' + ids(await cua.browsers.list()) + ' ' + ids((await cua.getState()).browsers))")).match(/has: (\S*) (\S*)/);
    assert.equal(state, listed);
    return listed;
  };
  let browser;
  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: { experimental: { [ACCESS_META]: { version: 1, connect: true } } }, clientInfo: { name: "test", version: "0" } });
    input.write(encodeMessage({ jsonrpc: "2.0", method: "notifications/initialized" }));
    await until(() => heard.length === 1);
    assert.deepEqual([heard[0].open, heard[0].connected], [false, false]);
    assert.equal(await names(), "builtin");
    assert.match(await js("await cua.browsers.get('extension')"), /open it with cua\.getApp/);

    assert.equal((await request("opensky/browser", { open: true })).result.open, true);
    browser = spawn(process.execPath, [hostScript, CHROME_STORE_ORIGIN], { env: { ...process.env, OPENSKY_BROWSER_SOCKET: socketPath, OPENSKY_BROWSER_RETRY_MS: "50" }, stdio: ["pipe", "pipe", "ignore"] });
    browser.stdout.on("data", nativeFrames({ onMessage(message) {
      if (message.method === "host.status" && message.params.daemon === "connected") browser.stdin.write(encodeFrame({ jsonrpc: "2.0", id: "h", method: "hello", params: { protocol: 1, extensionVersion: "1.3.0", browser: "chrome", instanceId: "i", features: [] } }));
    } }));
    await until(() => heard.length === 2);
    assert.deepEqual(heard[1], { version: 1, open: true, connected: true, extension: "1.3.0", browser: "chrome" });
    assert.equal(await names(), "extension,builtin");

    // The person takes the connection back.
    const after = (await request("opensky/browser", { open: false })).result;
    assert.deepEqual([after.open, after.connected], [false, false]);
    await until(() => heard.length === 3);
    assert.equal(heard[2].connected, false);
    assert.equal(await names(), "builtin");

    // And connects it again: the browser finds its way back by itself.
    await request("opensky/browser", { open: true });
    await until(() => heard.at(-1).connected);
    assert.equal(await names(), "extension,builtin");
    browser.kill();
    await until(() => !heard.at(-1).connected);
  } finally {
    browser?.kill();
    attached.close();
    await link.close();
  }
});

test("a number left behind by a server that is gone doesn't keep a new one from starting", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "osky-own-"));
  await writeFile(path.join(folder, "browser.pid"), `${process.ppid}\n`);
  const link = new ExtensionClient({ socketPath: path.join(folder, "browser.sock") });
  await link.listen();
  await link.close();
});

test("on Windows both ends meet at one pipe named after the path", () => {
  const at = meetingPath("C:\\data\\browser.sock", "win32");
  assert.match(at, /^\\\\\.\\pipe\\moss-opensky-browser-[0-9a-f]{8}$/);
  assert.equal(at, meetingPath("C:/data/browser.sock", "win32"));
  assert.equal(meetingPath("\\\\.\\pipe\\opensky-browser", "win32"), "\\\\.\\pipe\\opensky-browser");
  assert.equal(meetingPath("/data/browser.sock", "linux"), "/data/browser.sock");
});
