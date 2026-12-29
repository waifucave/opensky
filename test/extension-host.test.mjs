import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CHROME_STORE_ORIGIN,
  DEV_ORIGIN,
  EDGE_STORE_ORIGIN,
  installBrowserHost,
  launcherSource,
  stableNodePath,
  WINDOWS_BROWSER_KEYS,
} from "../src/browser/host-manifest.mjs";
import { keyInfo } from "../src/browser/extension-session.mjs";
import { LISTENER_RETRY_CAP_MS, retryDelay } from "../src/browser/native-host.mjs";
import { EXTENSION_CONNECT_TIMEOUT_MS } from "../src/browser/runtime.mjs";
import { ExtensionClient } from "../src/browser/extension-client.mjs";
import {
  createFrameParser,
  encodeFrame,
  encodeFrameBytes,
  OUTBOUND_MAX,
  rpcError,
  rpcResult,
  sanitizeJsonText,
} from "../src/browser/native-frame.mjs";
import { readPeer } from "../src/browser/peer.mjs";
import { setupBrowserRuntime } from "../src/browser/runtime.mjs";
import { solidPng } from "../src/png.mjs";

const hostScript = fileURLToPath(new URL("../src/browser/native-host.mjs", import.meta.url));
const DEV_ORIGIN_ARG = DEV_ORIGIN;

test("native frames round-trip, skip an oversize frame, and flatten newlines", () => {
  const frames = [];
  const oversized = [];
  const parser = createFrameParser({
    max: 32,
    onMessage: (message) => frames.push(message),
    onOversize: (length) => oversized.push(length),
  });
  const encoded = encodeFrame({ ok: 1 });
  parser(encoded.subarray(0, 2));
  assert.equal(frames.length, 0);
  parser(encoded.subarray(2));
  const tooBig = Buffer.from(`{"pad":"${"x".repeat(40)}"}`);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(tooBig.length, 0);
  parser(Buffer.concat([header, tooBig, encodeFrame({ after: true })]));
  assert.deepEqual(frames, [{ ok: 1 }, { after: true }]);
  assert.equal(oversized.length, 1);
  assert.equal(sanitizeJsonText("{\n\"a\": 1\r}"), '{ "a": 1 }');
  assert.throws(() => encodeFrameBytes(Buffer.alloc(OUTBOUND_MAX + 1)), /outbound frame/);
});

test("manifest install writes only existing browsers and never deletes", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "osky-manifest-"));
  const chrome = path.join(home, ".config", "google-chrome");
  const hosts = path.join(chrome, "NativeMessagingHosts");
  await mkdir(hosts, { recursive: true });
  await writeFile(path.join(hosts, "other.json"), "{}\n");
  const scriptPath = "/opt/opensky/src/browser/native-host.mjs";
  const execPath = "/usr/bin/node";
  const dry = await installBrowserHost({
    home,
    platform: "linux",
    execPath,
    scriptPath,
    dryRun: true,
  });
  assert.equal(dry.name, "com.opensky.browser");
  assert.equal(dry.wouldWrite.length, 1);
  assert.equal(await stat(path.join(hosts, "other.json")).then(() => true), true);
  await assert.rejects(stat(dry.wouldWrite[0]), { code: "ENOENT" });

  const installed = await installBrowserHost({ home, platform: "linux", execPath, scriptPath });
  assert.deepEqual(installed.wrote, dry.wouldWrite);
  const manifest = JSON.parse(await readFile(installed.wrote[0], "utf8"));
  assert.equal(manifest.name, "com.opensky.browser");
  assert.equal(manifest.type, "stdio");
  assert.deepEqual(manifest.allowed_origins, [CHROME_STORE_ORIGIN, EDGE_STORE_ORIGIN]);
  assert.equal(manifest.path, installed.launcherPath);
  const launcher = await readFile(installed.launcherPath, "utf8");
  assert.equal(launcher.includes("OPENSKY_BROWSER_HOST_TEST"), false);
  assert.match(launcher, /\/usr\/bin\/node/);
  assert.match(launcher, /native-host\.mjs/);
  assert.equal((await stat(installed.launcherPath)).mode & 0o111, 0o111);
  assert.equal(await readFile(path.join(hosts, "other.json"), "utf8"), "{}\n");
  const again = await installBrowserHost({ home, platform: "linux", execPath, scriptPath });
  assert.deepEqual(again.unchanged, installed.wrote);
  assert.deepEqual(again.wrote, []);

  // A client listening away from the default socket (MOSS's plugin listens in its data folder) bakes that
  // socket into the launcher, so the host Chrome starts finds the same one.
  const socketHome = await mkdtemp(path.join(tmpdir(), "osky-socket-"));
  await mkdir(path.join(socketHome, ".config", "google-chrome"), { recursive: true });
  const socketPath = path.join(socketHome, "plugin-data", "browser.sock");
  const withSocket = await installBrowserHost({ home: socketHome, platform: "linux", execPath, scriptPath, socketPath });
  assert.match(await readFile(withSocket.launcherPath, "utf8"), new RegExp(`OPENSKY_BROWSER_SOCKET='${socketPath.replaceAll("/", "\\/")}'`));
  assert.match(launcherSource({ execPath, scriptPath, dev: false, platform: "win32", socketPath: "C:\\data\\browser.sock" }), /set OPENSKY_BROWSER_SOCKET="C:\\data\\browser\.sock"/);

  const devHome = await mkdtemp(path.join(tmpdir(), "osky-dev-"));
  await mkdir(path.join(devHome, ".config", "chromium"), { recursive: true });
  const dev = await installBrowserHost({ home: devHome, platform: "linux", dev: true, execPath, scriptPath });
  const devManifest = JSON.parse(await readFile(dev.wrote[0], "utf8"));
  assert.equal(devManifest.name, "com.opensky.browser.dev");
  assert.deepEqual(devManifest.allowed_origins, [CHROME_STORE_ORIGIN, EDGE_STORE_ORIGIN, DEV_ORIGIN]);
  assert.match(await readFile(dev.launcherPath, "utf8"), /OPENSKY_BROWSER_DEV=1/);

  const macHome = await mkdtemp(path.join(tmpdir(), "osky-mac-"));
  await mkdir(path.join(macHome, "Library", "Application Support", "Google", "Chrome"), { recursive: true });
  const mac = await installBrowserHost({ home: macHome, platform: "darwin", execPath, scriptPath });
  assert.equal(mac.wrote.length, 1);
  assert.match(mac.wrote[0], /Google\/Chrome\/NativeMessagingHosts\/com\.opensky\.browser\.json$/);

  const winHome = await mkdtemp(path.join(tmpdir(), "osky-win-"));
  const localAppData = path.join(winHome, "Local");
  const registered = [];
  const win = await installBrowserHost({
    home: winHome,
    platform: "win32",
    localAppData,
    execPath: "C:\\Program Files\\nodejs\\node.exe",
    scriptPath: "C:\\opensky\\native-host.mjs",
    registryExists: (key) => key === "Software\\Google\\Chrome",
    registryWrite: (key, value) => registered.push([key, value]),
  });
  assert.equal(win.wrote.length, 1);
  assert.deepEqual(registered, [[
    "Software\\Google\\Chrome\\NativeMessagingHosts\\com.opensky.browser",
    win.wrote[0],
  ]]);
  const winLauncher = await readFile(win.launcherPath, "utf8");
  assert.match(winLauncher, /node\.exe/);
  assert.equal(winLauncher.includes("OPENSKY_BROWSER_HOST_TEST"), false);
  assert.equal(launcherSource({ execPath, scriptPath, dev: false, platform: "linux" }).includes("OPENSKY_BROWSER_HOST_TEST"), false);

  const profile = path.join(home, "cft-profile");
  const withProfile = await installBrowserHost({
    home,
    platform: "linux",
    execPath,
    scriptPath,
    userDataDir: profile,
  });
  const profileManifest = path.join(profile, "NativeMessagingHosts", "com.opensky.browser.json");
  assert.deepEqual(withProfile.wrote, [profileManifest]);
  assert.deepEqual(withProfile.registry, []);
  assert.equal(JSON.parse(await readFile(profileManifest, "utf8")).path, withProfile.launcherPath);

  const winProfile = path.join(winHome, "cft-profile");
  const winWithProfile = await installBrowserHost({
    home: winHome,
    platform: "win32",
    localAppData,
    execPath: "C:\\Program Files\\nodejs\\node.exe",
    scriptPath: "C:\\opensky\\native-host.mjs",
    userDataDir: winProfile,
    registryExists: (key) => key === "Software\\Google\\Chrome",
    registryWrite: () => {},
  });
  assert.deepEqual(winWithProfile.wrote, [path.join(winProfile, "NativeMessagingHosts", "com.opensky.browser.json")]);
  assert.deepEqual(winWithProfile.registry, []);
  assert.equal(WINDOWS_BROWSER_KEYS.includes("Software\\Google\\Chrome for Testing"), false);
  assert.equal(WINDOWS_BROWSER_KEYS.includes("Software\\Google\\Chrome"), true);
});

test("launcher node path survives a Homebrew upgrade", () => {
  const cellar = "/opt/homebrew/Cellar/node/25.4.0/bin/node";
  assert.equal(stableNodePath({
    execPath: cellar,
    exists: (file) => file === "/opt/homebrew/bin/node",
    pathNode: cellar,
  }), "/opt/homebrew/bin/node");
  assert.equal(stableNodePath({
    execPath: "/usr/local/Cellar/node/22.0.0/bin/node",
    exists: (file) => file === "/usr/local/bin/node",
  }), "/usr/local/bin/node");
  assert.equal(stableNodePath({
    execPath: "/usr/bin/node",
    exists: () => false,
    pathNode: null,
  }), "/usr/bin/node");
  const nvm = "/home/user/.nvm/versions/node/v22.14.0/bin/node";
  assert.equal(stableNodePath({
    execPath: nvm,
    exists: (file) => file === "/usr/local/bin/node",
    pathNode: "/usr/local/bin/node",
  }), "/usr/local/bin/node");
  assert.equal(stableNodePath({
    execPath: nvm,
    exists: () => true,
    pathNode: nvm,
  }), nvm);
});

test("host retry gap stays under a few seconds while nothing is listening", () => {
  const previous = process.env.OPENSKY_BROWSER_RETRY_MS;
  delete process.env.OPENSKY_BROWSER_RETRY_MS;
  try {
    assert.ok(LISTENER_RETRY_CAP_MS >= 2000 && LISTENER_RETRY_CAP_MS <= 3000);
    assert.equal(retryDelay(1_000, "unavailable"), LISTENER_RETRY_CAP_MS);
    assert.equal(retryDelay(60_000, "unavailable"), LISTENER_RETRY_CAP_MS);
    assert.equal(retryDelay(2_000, "unverified"), 30_000);
    assert.equal(retryDelay(2_000, "refused"), 30_000);
    assert.ok(EXTENSION_CONNECT_TIMEOUT_MS > LISTENER_RETRY_CAP_MS);
  } finally {
    if (previous === undefined) delete process.env.OPENSKY_BROWSER_RETRY_MS;
    else process.env.OPENSKY_BROWSER_RETRY_MS = previous;
  }
});

test("shifted keys send the shifted character", () => {
  const shifted = keyInfo("b", { shift: true });
  assert.equal(shifted.key, "B");
  assert.equal(shifted.text, "B");
  assert.equal(shifted.code, "KeyB");
  const plain = keyInfo("b");
  assert.equal(plain.key, "b");
  assert.equal(plain.text, "b");
  const bang = keyInfo("1", { shift: true });
  assert.equal(bang.key, "!");
  assert.equal(bang.text, "!");
  assert.equal(bang.code, "Digit1");
});

test("the peer's credentials name this process, and the connection goes on", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "osky-peer-"));
  const sock = path.join(dir, "s.sock");
  const server = net.createServer((other) => other.pipe(other));
  await new Promise((resolve) => server.listen(sock, resolve));
  try {
    const client = net.connect(sock);
    await new Promise((resolve, reject) => {
      client.once("connect", resolve);
      client.once("error", reject);
    });
    const peer = readPeer(client);
    // The connection the child was shown is still this one's, and works both ways.
    const said = new Promise((resolve) => client.once("data", (data) => resolve(String(data))));
    client.write("still here");
    assert.equal(await said, "still here");
    client.destroy();
    assert.equal(peer.available, true);
    assert.equal(peer.pid, process.pid);
    assert.equal(peer.uid, process.getuid());
  } finally {
    server.close();
  }
});

test("host rejects an origin that is not on its allowlist", async () => {
  const child = spawn(process.execPath, [hostScript, "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"], {
    env: { ...process.env, OPENSKY_BROWSER_DEV: "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const code = await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(code, 1);
});

test("a listener gone before its first line ends the wait without announcing a connection", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "osky-early-close-"));
  const sock = path.join(dir, "browser.sock");
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(sock, resolve));
  const child = spawn(process.execPath, [hostScript, DEV_ORIGIN_ARG], {
    env: hostEnv(sock),
    stdio: ["pipe", "pipe", "ignore"],
  });
  const messages = [];
  child.stdout.on("data", createFrameParser({ onMessage: (message) => messages.push(message) }));
  try {
    const status = await waitFor(messages, (message) => message.method === "host.status", 3000);
    assert.equal(status.params.daemon, "unverified");
  } finally {
    child.kill();
    server.close();
  }
});

test("host refuses a runtime whose token does not match", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "osky-unverified-"));
  const sock = path.join(dir, "browser.sock");
  await writeFile(path.join(dir, "browser.pid"), `${process.pid}\n`, { mode: 0o600 });
  await writeFile(path.join(dir, "browser.token"), "secret", { mode: 0o600 });
  const server = net.createServer((socket) => {
    socket.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "bridge.hello",
      params: { token: "nope", pid: process.pid },
    })}\n`);
  });
  await new Promise((resolve) => server.listen(sock, resolve));
  const child = spawn(process.execPath, [hostScript, DEV_ORIGIN_ARG], {
    env: hostEnv(sock),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const messages = [];
  const parser = createFrameParser({ onMessage: (message) => messages.push(message) });
  child.stdout.on("data", (chunk) => parser(chunk));
  try {
    const status = await waitFor(messages, (message) => message.method === "host.status", 3000);
    assert.equal(status.params.daemon, "unverified");
  } finally {
    child.kill();
    server.close();
  }
});

test("fake extension handshake, not_allowed, and disconnect", { timeout: 20000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "osky-host-"));
  const sock = path.join(dir, "browser.sock");
  const client = new ExtensionClient({ socketPath: sock });
  const stderr = [];
  const messages = [];
  let hold = false;
  let badShot = false;
  let secureFocus = false;
  let setterVerdict = "ok";
  let child;
  t.after(() => {
    child?.kill();
  });
  const seen = [];

  function send(value) {
    child.stdin.write(Buffer.isBuffer(value) ? value : encodeFrame(value));
  }

  function answer(message) {
    if (hold) return;
    seen.push(message);
    const reply = (result) => send(rpcResult(message.id, result));
    const fail = (code, text, data = {}) => send(rpcError(message.id, { message: text, data: { code, ...data } }));
    if (message.method === "tabs.mute") return fail("not_allowed", "mute is refused");
    if (message.method === "tabs.create") {
      return reply({
        tab: {
          tabKey: "41",
          url: "",
          title: "",
          active: false,
          agent: true,
          group: "opensky · work",
          sessionId: message.params.sessionId,
        },
      });
    }
    if (message.method === "tabs.list") {
      return reply({
        tabs: [
          { tabKey: "41", url: "https://example.com/", title: "Example", active: false, agent: true, group: "OpenSky · work" },
          { tabKey: "99", url: "https://user.example/", title: "Mine", active: true, agent: false, group: "Personal" },
        ],
      });
    }
    if (message.method === "debugger.attach") return reply({ viewport: [1200, 740], dpr: 1 });
    if (message.method === "cdp.subscribe" || message.method === "overlay" || message.method === "ping" || message.method === "tabs.close") {
      return reply({});
    }
    if (message.method === "cdp.send") return answerCdp(message, reply);
    return fail("not_allowed", `${message.method} is not handled by the fake`);
  }

  function answerCdp(message, reply) {
    const { method, params } = message.params;
    if (method === "Page.getFrameTree") {
      return reply({ result: { frameTree: { frame: { id: "F1", url: "https://example.com/" } } } });
    }
    if (method === "Page.createIsolatedWorld") {
      assert.equal(params.worldName, "winter");
      assert.equal(params.grantUniversalAccess, undefined);
      assert.equal(params.grantUniveralAccess, undefined);
      return reply({ result: { executionContextId: 3 } });
    }
    if (method === "Page.navigate") {
      reply({ result: { frameId: "F1", loaderId: "L1" } });
      send({
        jsonrpc: "2.0",
        method: "cdp.event",
        params: { tabKey: "41", method: "Page.loadEventFired", params: {} },
      });
      return;
    }
    if (method === "Page.getLayoutMetrics") {
      return reply({ result: { cssVisualViewport: { pageX: 12, pageY: 480, clientWidth: 1200, clientHeight: 740 } } });
    }
    if (method === "Page.captureScreenshot") {
      const width = badShot ? 1 : params.clip.width;
      const height = badShot ? 1 : params.clip.height;
      return reply({ result: { data: solidPng(width, height).toString("base64") } });
    }
    if (method === "Runtime.evaluate") {
      assert.equal(params.contextId, 3);
      const expression = params.expression;
      let value = null;
      if (expression.includes("setFieldBySelector") || expression.includes("setFieldAtPoint")) value = setterVerdict;
      else if (expression.includes("fieldFactsBySelector")) value = { secure: false, select: false, file: false, picker: false, editable: false };
      else if (expression.includes("activeElement") && !expression.includes("visit")) value = secureFocus ? "secure" : "";
      else if (expression.includes("outerHTML") || expression.includes("serialize")) value = "<html><body>ok</body></html>";
      else if (expression.includes("document.readyState")) value = "complete";
      else if (expression.includes("document.title")) value = "Example";
      else if (expression.includes("location.href")) value = "https://example.com/";
      else if (expression.includes("querySelector")) {
        value = expression.includes("Boolean(")
          ? !expression.includes("missing")
          : (expression.includes("missing") ? null : { x: 4, y: 6 });
      } else if (expression.includes("visit")) {
        value = [{ index: 0, role: "body", name: "ok", depth: 0, bounds: { x: 0, y: 0, width: 10, height: 10 }, at: { x: 5, y: 5 } }];
      }
      return reply({ result: { result: { type: "string", value } } });
    }
    return reply({ result: {} });
  }

  try {
    child = spawn(process.execPath, [hostScript, DEV_ORIGIN_ARG], {
      env: hostEnv(sock, { OPENSKY_BROWSER_RETRY_MS: "80" }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.stdin.on("error", () => {});
    const parser = createFrameParser({
      onMessage(message) {
        messages.push(message);
        if (message.id != null && String(message.id).startsWith("d")) answer(message);
      },
    });
    child.stdout.on("data", (chunk) => parser(chunk));

    send({ jsonrpc: "2.0", id: "e9", method: "ping", params: {} });
    const disconnected = await waitFor(messages, (message) => message.id === "e9", 3000);
    assert.equal(disconnected.error.data.code, "disconnected");

    await client.listen();
    assert.equal((await stat(sock)).mode & 0o777, 0o600);
    const connected = await waitFor(messages, (message) => message.method === "host.status" && message.params.daemon === "connected", 3000);
    assert.deepEqual(connected.params, { daemon: "connected" });

    const helloReady = client.waitForHello(3000);
    const helloBody = [
      "{",
      '  "jsonrpc": "2.0",',
      '  "id": "e0",',
      '  "method": "hello",',
      '  "params": { "protocol": 0, "extensionVersion": "0.1.0", "instanceId": "old" }',
      "}",
    ].join("\n");
    send(encodeFrameBytes(helloBody));
    const mismatch = await waitFor(messages, (message) => message.id === "e0", 3000);
    assert.equal(mismatch.error.data.code, "protocol_mismatch");
    assert.match(mismatch.error.message, /update Winter for Chrome/);

    send({
      jsonrpc: "2.0",
      id: "e1",
      method: "hello",
      params: {
        protocol: 1,
        extensionVersion: "1.2.0",
        instanceId: "11111111-1111-1111-1111-111111111111",
        features: ["cdp3", "mute", "group", "tabFacts"],
      },
    });
    const helloFrame = await waitFor(messages, (message) => message.id === "e1", 3000);
    const hello = await helloReady;
    assert.equal(helloFrame.result.protocol, 1);
    assert.deepEqual(helloFrame.result.backend, { id: "opensky", name: "opensky" });
    assert.equal(hello.backend.name, "opensky");

    for (const method of ["tabs.present", "windows.list", "history.search", "bookmarks.search", "downloads.arm", "watch.arm", "watch.cancel"]) {
      await assert.rejects(
        () => client.request(method, {}),
        (error) => error.code === "not_allowed",
      );
    }
    await assert.rejects(
      () => client.request("tabs.keep", { tabKey: "41", group: "Personal" }),
      (error) => error.code === "not_allowed",
    );
    assert.equal(seen.some((message) => ["tabs.present", "windows.list", "history.search", "bookmarks.search", "downloads.arm", "watch.arm"].includes(message.method)), false);

    const runtime = await setupBrowserRuntime({
      extensionClient: client,
      viewport: { width: 1280, height: 720 },
    });
    const browser = await runtime.agent.browsers.get("extension");
    assert.equal(await runtime.agent.browsers.get("extension"), browser);
    const tab = await browser.tabs.new();
    assert.match(seen.find((message) => message.method === "tabs.create").params.sessionId, /^osky_/);
    assert.equal(tab.info().url, "https://example.com/");
    assert.equal(tab.info().title, "Example");
    assert.equal(await tab.goto("https://example.com/"), "https://example.com/");
    assert.equal(await tab.title(), "Example");
    assert.match(await tab.content(), /ok/);
    assert.match(await tab.snapshot(), /\[0\] body "ok"/);
    await tab.click({ selector: "#go" });
    await tab.click({ element_index: 0 });
    await tab.type("hi");
    await tab.press("ctrl+a");
    await tab.press("shift+b");
    const shifted = seen.find((message) => (
      message.method === "cdp.send"
      && message.params.method === "Input.dispatchKeyEvent"
      && message.params.params.type === "keyDown"
      && message.params.params.code === "KeyB"
    ));
    assert.equal(shifted.params.params.key, "B");
    assert.equal(shifted.params.params.text, "B");
    assert.equal(shifted.params.params.modifiers, 8);
    await tab.scroll({ deltaY: 120 });
    const shotAt = seen.length;
    const shot = await tab.screenshot();
    const shotMessages = seen.slice(shotAt);
    const hidden = shotMessages.findIndex((message) => message.method === "overlay" && message.params.active === false);
    const captured = shotMessages.findIndex((message) => message.method === "cdp.send" && message.params.method === "Page.captureScreenshot");
    const restored = shotMessages.findIndex((message) => message.method === "overlay" && message.params.active === true);
    assert.ok(hidden !== -1 && hidden < captured && restored > captured);
    assert.equal(browser.viewport.width, 1280);
    assert.equal(browser.viewport.height, 720);
    assert.equal(shot.width, 1200);
    assert.equal(shot.height, 740);
    const capture = shotMessages.find((message) => message.method === "cdp.send" && message.params.method === "Page.captureScreenshot");
    assert.equal(capture.params.params.clip.x, 12);
    assert.equal(capture.params.params.clip.y, 480);
    assert.equal(capture.params.params.clip.scale, 1);
    assert.ok(seen.some((message) => (
      message.method === "cdp.send"
      && message.params.method === "Runtime.evaluate"
      && String(message.params.params.expression).includes("visit")
      && String(message.params.params.expression).includes("shadowRoot")
    )));
    badShot = true;
    await assert.rejects(() => tab.screenshot(), (error) => error.code === "screenshot_size");
    badShot = false;
    secureFocus = true;
    await assert.rejects(
      () => tab.type("hunter2"),
      (error) => error.code === "not_allowed" && /password or payment field/.test(error.message) && /fill it in themselves/.test(error.message),
    );
    await assert.rejects(
      () => tab.press("Enter"),
      (error) => error.code === "not_allowed" && /password or payment field/.test(error.message),
    );
    secureFocus = false;
    await tab.type("ordinary words");
    await tab.select({ selector: "#country" }, "Canada");
    setterVerdict = "secure";
    await assert.rejects(
      () => tab.select({ selector: "#pw" }, "x"),
      (error) => error.code === "not_allowed" && /password or payment field/.test(error.message),
    );
    setterVerdict = "ok";
    const listed = await browser.tabs.list();
    assert.deepEqual(listed.map((item) => item.tabKey), ["41"]);

    const before = seen.length;
    await assert.rejects(() => tab.goto("file:///etc/passwd"), (error) => error.code === "invalid_argument");
    await assert.rejects(
      () => client.request("cdp.send", { tabKey: "41", method: "Runtime.evaluate", params: { expression: "1" } }),
      (error) => error.code === "not_allowed",
    );
    await assert.rejects(
      () => client.request("cdp.send", {
        tabKey: "41",
        method: "Page.createIsolatedWorld",
        params: { frameId: "F1", worldName: "main", grantUniveralAccess: true },
      }),
      (error) => error.code === "not_allowed",
    );
    assert.equal(seen.length, before);
    assert.equal(seen.some((message) => message.method === "tabs.present"), false);
    assert.ok(seen.some((message) => message.method === "cdp.send" && message.params.method === "Page.createIsolatedWorld"));
    assert.ok(seen.some((message) => message.method === "cdp.send" && message.params.method === "Input.insertText" && message.params.params.text === "hi"));
    assert.ok(seen.some((message) => message.method === "cdp.send" && message.params.method === "Input.dispatchMouseEvent" && message.params.params.type === "mousePressed" && message.params.params.x === 5));

    await assert.rejects(
      () => client.request("tabs.mute", { tabKey: "41", muted: true }),
      (error) => error.code === "not_allowed" && error.details.code === "not_allowed",
    );
    assert.deepEqual(await client.request("ping", {}), {});

    send({ jsonrpc: "2.0", method: "stop.pressed", params: { tabKey: "41" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await assert.rejects(
      () => tab.click({ x: 1, y: 1 }),
      (error) => error.code === "not_allowed" && /stopped the work in this tab/.test(error.message),
    );

    hold = true;
    const pending = client.request("ping", {});
    child.stdin.end();
    await assert.rejects(pending, (error) => error.code === "browser_disconnected");
    assert.equal(browser.disconnected, true);
    assert.equal(tab.closed, true);
    assert.equal(client.released, true);
    await assert.rejects(() => tab.url(), (error) => error.code === "browser_disconnected" || error.code === "tab_closed");
  } catch (error) {
    const detail = Buffer.concat(stderr).toString();
    if (detail) error.message = `${error.message}\n${detail}`;
    throw error;
  } finally {
    child?.kill();
    await client.close().catch(() => {});
  }
});

function hostEnv(socketPath, extra = {}) {
  return {
    ...process.env,
    OPENSKY_BROWSER_DEV: "1",
    OPENSKY_BROWSER_SOCKET: socketPath,
    OPENSKY_BROWSER_HOST_TEST: "",
    ...extra,
  };
}

async function waitFor(messages, predicate, ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const index = messages.findIndex(predicate);
    if (index >= 0) return messages.splice(index, 1)[0];
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for a frame: ${JSON.stringify(messages)}`);
}
