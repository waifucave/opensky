import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DriverClient, SocketClient } from "../src/backends/driver-client.mjs";
import { createMacosClient } from "../src/backends/macos.mjs";
import { calls } from "../src/call-context.mjs";

const fake = fileURLToPath(new URL("./fixtures/fake-helper.mjs", import.meta.url));

test("the driver's shorter timeout stops the long input it is about to forget", async () => {
  for (const client of [new SocketClient({ socketPath: "/unused" }), new DriverClient("/unused", [])]) {
    const sent = [];
    const wire = { pendingOwn: new Map(), write: (line) => sent.push(JSON.parse(line)) };
    if (client instanceof SocketClient) client.ensure = async () => wire;
    else client.child = { stdin: wire };
    await assert.rejects(client.request("type_text", { text: "long" }, 10), { code: "driver_timeout", message: /may have happened, or a part of it\. Look again/ });
    await assert.rejects(client.request("tree", {}, 10), { code: "driver_timeout" });
    assert.deepEqual(sent.map((line) => line.cmd), ["type_text", "stop_act", "tree"]);
    assert.deepEqual(sent[1].acts, [sent[0].id]);
    assert.equal(new Set(sent.map((line) => line.id)).size, 3);
  }
});

test("a driver that ends in the middle of an act says that it may have happened", async () => {
  const client = new DriverClient(process.execPath, ["-e", `process.stdin.once("data", () => { console.error("a trace of the driver's own"); process.exit(1); })`]);
  await assert.rejects(client.request("click", { x: 1, y: 1 }), (error) => error.code === "driver_exited" && /may have happened/.test(error.message) && !/trace/.test(error.message));
  await assert.rejects(client.request("tree"), { code: "driver_exited" });
});

test("Stop during reconnect discards the input before writing to the new socket", async () => {
  const client = new SocketClient({ socketPath: "/unused" });
  const call = { stopped: false };
  const writes = [];
  let connect;
  client.ensure = () => new Promise((resolve) => { connect = resolve; });
  const clicked = calls.run(call, () => client.request("click", { x: 10, y: 20 }));
  call.stopped = true;
  const pendingOwn = new Map();
  connect({ pendingOwn, write(line) {
    const request = JSON.parse(line);
    writes.push(request.cmd);
    pendingOwn.get(request.id).resolve({});
  } });
  await assert.rejects(clicked, { code: "stopped" });
  assert.deepEqual(writes, []);
});

test("a lost reply never repeats an input, but a dropped read still reconnects", async () => {
  const client = new SocketClient({ socketPath: "/unused" });
  const attempts = [];
  client.attempt = async (cmd) => {
    attempts.push(cmd);
    if (attempts.at(-2) !== cmd) throw Object.assign(new Error("reply lost"), { code: "driver_dropped" });
    return "read";
  };
  for (const cmd of ["click", "drag", "scroll", "press_key", "type_text", "screen_input"]) {
    await assert.rejects(client.request(cmd), { code: "driver_dropped" });
    assert.equal(attempts.filter((c) => c === cmd).length, 1);
  }
  assert.equal(await client.request("tree"), "read");
  assert.deepEqual(attempts.slice(-2), ["tree", "tree"]);
});

function scratch() {
  // Unix socket paths are short; stay under the system temp folder.
  const dir = mkdtempSync(path.join(tmpdir(), "osk-"));
  return { dir, sock: path.join(dir, "h.sock"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

function startFake(sock, children) {
  const child = spawn(process.execPath, [fake, "--socket", sock], { stdio: "ignore" });
  children.push(child);
  return child;
}

test("a request gets its reply over the socket", async () => {
  const { sock, done } = scratch();
  const children = [];
  const client = new SocketClient({ socketPath: sock, retryMs: 20, appPath: "/unused", launcher: async () => {} });
  try {
    startFake(sock, children);
    // Not listening yet on the first try: the launcher is a no-op, the wait loop finds the socket.
    const reply = await client.request("ping", { prompt: false });
    assert.equal(reply.cmd, "ping");
  } finally {
    await client.close();
    for (const child of children) child.kill("SIGTERM");
    done();
  }
});

test("a dropped connection is retried once and the next request reconnects", async () => {
  const { sock, done } = scratch();
  const children = [];
  const client = new SocketClient({ socketPath: sock });
  try {
    startFake(sock, children);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await client.request("one")).cmd, "one");
    // The fake closes the connection on "drop"; the retry reconnects and is dropped again.
    await assert.rejects(client.request("drop"), (error) => error.code === "driver_dropped");
    assert.equal((await client.request("two")).cmd, "two");
  } finally {
    await client.close();
    for (const child of children) child.kill("SIGTERM");
    done();
  }
});

test("launch-if-missing calls the launcher, then connects", async () => {
  const { sock, done } = scratch();
  const children = [];
  const launches = [];
  const client = new SocketClient({
    socketPath: sock,
    appPath: "/Apps/OpenSky Helper.app",
    retryMs: 20,
    launcher: async (info) => {
      launches.push(info);
      startFake(info.socketPath, children);
    },
  });
  try {
    const reply = await client.request("list_apps");
    assert.equal(reply.cmd, "list_apps");
    assert.equal(launches.length, 1);
    assert.equal(launches[0].app, "/Apps/OpenSky Helper.app");
    assert.equal(launches[0].socketPath, sock);
    await client.request("list_apps");
    assert.equal(launches.length, 1, "a live connection is not launched again");
  } finally {
    await client.close();
    for (const child of children) child.kill("SIGTERM");
    done();
  }
});

test("a helper that never listens gives a clear error after the wait", async () => {
  const { sock, done } = scratch();
  const client = new SocketClient({ socketPath: sock, appPath: "/Apps/X.app", launcher: async () => {}, launchWaitMs: 150, retryMs: 20 });
  try {
    await assert.rejects(client.request("ping"), (error) => error.code === "driver_unavailable" && /did not start/.test(error.message));
  } finally {
    done();
  }
});

test("with no app configured nothing is launched and the error says so", async () => {
  const { sock, done } = scratch();
  let launched = 0;
  const client = new SocketClient({ socketPath: sock, launcher: async () => { launched += 1; } });
  try {
    await assert.rejects(client.request("ping"), (error) => error.code === "driver_unavailable" && /OPENSKY_HELPER_APP/.test(error.message));
    assert.equal(launched, 0);
  } finally {
    done();
  }
});

test("stdio is chosen when no socket is configured", () => {
  const client = createMacosClient({ env: {}, exists: (file) => file.endsWith("opensky-helper") });
  assert.equal(client.constructor.name, "DriverClient");
  assert.match(client.command, /OpenSky Helper\.app\/Contents\/MacOS\/opensky-helper$/);
  const old = createMacosClient({ env: {}, exists: (file) => file.endsWith("opensky-sky-driver") });
  assert.match(old.command, /opensky-sky-driver$/);
  assert.throws(
    () => createMacosClient({ env: {}, exists: () => false }),
    (error) => error.code === "driver_missing" && /npm run build:helper/.test(error.message),
  );
});

test("a socket in the environment selects the socket client", () => {
  const client = createMacosClient({ env: { OPENSKY_HELPER_SOCKET: "/tmp/x.sock", OPENSKY_HELPER_APP: "/Apps/H.app" } });
  assert.equal(client.constructor.name, "SocketClient");
  assert.equal(client.socketPath, "/tmp/x.sock");
  assert.equal(client.appPath, "/Apps/H.app");
});

test("a launcher whose open failed stops the wait at once", async () => {
  const { sock, done } = scratch();
  const handle = { failure: null };
  const client = new SocketClient({
    socketPath: sock,
    appPath: "/Apps/X.app",
    launchWaitMs: 30000,
    retryMs: 20,
    launcher: async () => {
      setTimeout(() => { handle.failure = "open exited with 1"; }, 50);
      return handle;
    },
  });
  const started = Date.now();
  try {
    await assert.rejects(client.request("ping"), (error) => error.code === "driver_unavailable" && /open exited with 1/.test(error.message));
    assert.ok(Date.now() - started < 5000);
  } finally {
    done();
  }
});

test("a reply hook that throws does not hold up the request, and bytes counts UTF-8 bytes", async () => {
  const { sock, done } = scratch();
  const children = [];
  const client = new SocketClient({ socketPath: sock, retryMs: 20, appPath: "/unused", launcher: async () => {} });
  const seen = [];
  client.onReply = (record) => {
    seen.push(record);
    throw new Error("hook failure");
  };
  try {
    startFake(sock, children);
    const reply = await client.request("é", {});
    assert.equal(reply.cmd, "é");
    assert.equal((await client.request("two")).cmd, "two");
    assert.equal(seen.length, 2);
    const line = JSON.stringify({ id: 1, ok: true, result: { cmd: "é", pid: children[0].pid } });
    assert.equal(seen[0].bytes, Buffer.byteLength(line));
    assert.ok(seen[0].bytes > line.length);
  } finally {
    await client.close();
    for (const child of children) child.kill("SIGTERM");
    done();
  }
});

test("a late acknowledgement of nobody retires that socket and the next one clears before any work", { timeout: 12000 }, async () => {
  const heard = [];
  let late;
  const client = new SocketClient({ connect() {
    let newest = 0;
    const connection = heard.push([]);
    const socket = new Duplex({
      read() {},
      write(line, _, done) {
        const m = JSON.parse(String(line));
        heard[connection - 1].push([m.cmd, m.number, m.owner]);
        done();
        if (connection === 1) { this.destroy(); return; }
        const applied = m.cmd !== "pill" || m.number > newest;
        if (m.cmd === "pill" && applied) newest = m.number;
        const answer = () => this.push(JSON.stringify({ id: m.id, ok: true, result: { applied } }) + "\n");
        if (connection === 2 && applied) late = answer;
        else answer();
      },
    });
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  } });
  try {
    await assert.rejects(client.request("pill", { number: 30, owner: 7 }), { code: "driver_dropped" });
    await assert.rejects(client.request("release_keys"), { code: "driver_timeout" });
    assert.equal(client.connected, false);
    late();
    await client.request("ping");
    await client.request("screen_info");
    await client.request("pill", { number: 32, owner: 8 });
    await client.request("screen_input", { owner: 8 });
    assert.deepEqual(heard, [
      [["pill", 30, 7]],
      [["pill", 31, undefined]],
      [["pill", 31, undefined], ["ping", undefined, undefined], ["screen_info", undefined, undefined],
        ["pill", 32, 8], ["screen_input", undefined, 8]],
    ]);
  } finally { await client.close(); }
});
