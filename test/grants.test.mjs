import assert from "node:assert/strict";
import test from "node:test";
import { guardGrants, hostHelperName } from "../src/backends/macos.mjs";
import { SkyError } from "../src/errors.mjs";

// A client stand-in: records each request and answers pings from `state`.
function fakeClient(state) {
  const calls = [];
  return {
    calls,
    state,
    async request(cmd, params = {}) {
      calls.push({ cmd, ...params });
      if (cmd === "ping") return { ...state, platform: "macos" };
      return { ok: true, cmd };
    },
  };
}

const pings = (client) => client.calls.filter((c) => c.cmd === "ping");

test("with both grants, the first request goes through after one look, and later ones go straight", async () => {
  const client = guardGrants(fakeClient({ accessibility: true, screenRecording: true }));
  assert.equal((await client.request("list_apps")).cmd, "list_apps");
  assert.equal((await client.request("tree")).cmd, "tree");
  assert.deepEqual(pings(client).map((c) => c.prompt), [false]);
});

test("a missing grant is answered in words naming it and where to give it, and the request is not sent", async () => {
  const client = guardGrants(fakeClient({ accessibility: true, screenRecording: false }));
  await assert.rejects(client.request("screenshot"), (error) => {
    assert.ok(error instanceof SkyError);
    assert.equal(error.code, "permission_missing");
    assert.match(error.message, /Screen Recording/);
    assert.match(error.message, /System Settings > Privacy & Security > Screen & System Audio Recording/);
    assert.match(error.message, /offers to quit and reopen OpenSky Helper, accept: MOSS starts the helper again on its own/);
    assert.doesNotMatch(error.message, /Accessibility/);
    return true;
  });
  assert.equal(client.calls.some((c) => c.cmd === "screenshot"), false);
});

test("Accessibility alone: where to turn it on, that it takes effect at once, and no quit-and-reopen step", async () => {
  const client = guardGrants(fakeClient({ accessibility: false, screenRecording: true }));
  await assert.rejects(client.request("click"), (error) => {
    assert.match(error.message, /System Settings > Privacy & Security > Accessibility/);
    assert.match(error.message, /takes effect at once/);
    assert.doesNotMatch(error.message, /quit and reopen|Screen Recording/);
    return true;
  });
});

test("after Screen Recording is turned on and the helper came back, the next call looks without prompting and goes through", async () => {
  const client = guardGrants(fakeClient({ accessibility: true, screenRecording: false }));
  await assert.rejects(client.request("screenshot"), /Screen Recording/);
  // macOS still says no until the helper is restarted: said again, no second prompt.
  await assert.rejects(client.request("screenshot"), /Screen Recording/);
  client.state.screenRecording = true;
  assert.equal((await client.request("screenshot")).cmd, "screenshot");
  assert.deepEqual(pings(client).map((c) => c.prompt), [false, true, false, false]);
});

test("macOS is asked to show its prompts once; later calls look without prompting and say it again", async () => {
  const client = guardGrants(fakeClient({ accessibility: false, screenRecording: false }));
  const messages = [];
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(client.request("click"), (error) => {
      messages.push(error.message);
      return true;
    });
  }
  assert.deepEqual(pings(client).map((c) => c.prompt), [false, true, false, false]);
  for (const m of messages) {
    assert.match(m, /Accessibility and Screen Recording/);
    assert.match(m, /Privacy & Security > Accessibility \(add it with \+ if it is not listed\)\. It takes effect at once\. Turn on OpenSky Helper in System Settings > Privacy & Security > Screen & System Audio Recording/);
  }
  assert.match(messages[0], /^macOS is asking for/);
  assert.match(messages[1], /^OpenSky Helper does not have/);
});

test("once the person grants them, the next request goes through and nothing is asked again", async () => {
  const client = guardGrants(fakeClient({ accessibility: false, screenRecording: false }));
  await assert.rejects(client.request("click"), /Accessibility/);
  client.state.accessibility = true;
  client.state.screenRecording = true;
  assert.equal((await client.request("click")).cmd, "click");
  assert.deepEqual(pings(client).map((c) => c.prompt), [false, true, false]);
  await client.request("click");
  assert.equal(pings(client).length, 3);
});

test("a permission the person takes back is named at the next call that fails for it, and an ordinary failure stays what it is", async () => {
  const fake = fakeClient({ accessibility: true, screenRecording: true });
  const plain = fake.request;
  const answers = { click: () => { throw new SkyError("window_changed", "The window changed or closed."); }, screenshot: () => ({ error: "The picture failed." }) };
  fake.request = async (cmd, params) => { const done = await plain(cmd, params); return answers[cmd] ? answers[cmd]() : done; };
  const client = guardGrants(fake, { dontLaunch: true, hostName: "MOSS Screen" });
  await client.request("tree");
  await assert.rejects(client.request("click"), { code: "window_changed" });
  assert.equal((await client.request("screenshot")).error, "The picture failed.");
  client.state.accessibility = false;
  await assert.rejects(client.request("click"), (error) => error.code === "permission_missing" && /^MOSS Screen does not have Accessibility yet/.test(error.message));
  // From then on it is looked at before a request, as at the beginning.
  await assert.rejects(client.request("tree"), { code: "permission_missing" });
  Object.assign(client.state, { accessibility: true });
  assert.equal((await client.request("tree")).cmd, "tree");
  client.state.screenRecording = false;
  await assert.rejects(client.request("screenshot"), /Screen Recording/);
  assert.ok(pings(client).every((one) => one.prompt === false));
});

test("where the host asks for its own app, macOS is never made to ask: each call only looks, and the words name that app and the host's window", async () => {
  const client = guardGrants(fakeClient({ accessibility: false, screenRecording: false }), { dontLaunch: true, hostName: "MOSS Screen" });
  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(client.request("click"), (error) => {
      assert.equal(error.code, "permission_missing");
      assert.deepEqual(error.details?.missing ?? error.missing, ["accessibility", "screenRecording"]);
      assert.match(error.message, /^MOSS Screen does not have Accessibility and Screen Recording yet\. MOSS asks the person for them in a window of its own/);
      assert.match(error.message, /Run the code again once they have answered; trying before that changes nothing.*end the turn/);
      assert.doesNotMatch(error.message, /OpenSky|System Settings/);
      return true;
    });
  }
  client.state.accessibility = true;
  await assert.rejects(client.request("click"), /^SkyError: MOSS Screen does not have Screen Recording yet\. MOSS asks the person for it in/);
  client.state.screenRecording = true;
  assert.equal((await client.request("click")).cmd, "click");
  assert.deepEqual(pings(client).map((c) => c.prompt), [false, false, false, false]);
});

test("nothing listening where the host asks: the person may be being asked, so try again after their answer; not a word about turning OpenSky off", async () => {
  const client = guardGrants({ async request() { throw new SkyError("driver_unavailable", "No OpenSky helper is listening at /x."); } }, { dontLaunch: true, hostName: "MOSS Screen" });
  await assert.rejects(client.request("list_apps"), (error) => {
    assert.equal(error.code, "driver_unavailable");
    assert.match(error.message, /^MOSS Screen is not ready\. While MOSS's window asks the person for its permissions/);
    assert.match(error.message, /run the code again once they have answered/);
    assert.match(error.message, /once more in a few seconds\. If it says this again, .*end the turn/);
    assert.doesNotMatch(error.message, /OpenSky|off and on/);
    return true;
  });
});

test("the host's name for its app: one plain line, or OpenSky Helper as before", () => {
  assert.equal(hostHelperName({ OPENSKY_HELPER_NAME: " MOSS\n Screen " }), "MOSS Screen");
  assert.equal(hostHelperName({}), null);
  assert.equal(hostHelperName({ OPENSKY_HELPER_NAME: "" }), null);
  assert.equal(hostHelperName({ OPENSKY_HELPER_NAME: "x".repeat(61) }), null);
});

test("a ping itself (doctor, permissions) is never held back", async () => {
  const client = guardGrants(fakeClient({ accessibility: false, screenRecording: false }));
  assert.equal((await client.request("ping", { prompt: false })).accessibility, false);
});

test("no helper listening, with none for the client to start: said in words that MOSS starts it again, before and after the grants", async () => {
  let up = false;
  const client = {
    async request(cmd) {
      if (!up) throw new SkyError("driver_unavailable", "No OpenSky helper is listening at /x and no helper app is configured to start. Set OPENSKY_HELPER_APP ...");
      return cmd === "ping" ? { accessibility: true, screenRecording: true } : { ok: true };
    },
  };
  guardGrants(client, { dontLaunch: true });
  const words = [];
  await assert.rejects(client.request("list_apps"), (error) => {
    assert.equal(error.code, "driver_unavailable");
    words.push(error.message);
    return true;
  });
  assert.doesNotMatch(words[0], /OPENSKY_HELPER_APP/);
  assert.match(words[0], /MOSS starts it again on its own within a few seconds/);
  up = true;
  assert.deepEqual(await client.request("list_apps"), { ok: true });
  // The helper goes away later (its app quit and reopened): the same words, not the client's setting hint.
  up = false;
  await assert.rejects(client.request("list_apps"), (error) => error.message === words[0]);
  up = true;
  assert.deepEqual(await client.request("list_apps"), { ok: true });
});

test("the MOSS-mode server lists its tools with no helper there, never connects or launches at startup, and a call says the host's app isn't ready", async () => {
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = mkdtempSync(path.join(tmpdir(), "osg-"));
  const sock = path.join(dir, "h.sock");
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const child = spawn(process.execPath, [cli, "repl", "--host", "moss", "--backend", "macos"], {
    env: { PATH: process.env.PATH, OPENSKY_HELPER_SOCKET: sock, OPENSKY_HELPER_NAME: "MOSS Screen" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  try {
    const answers = new Map();
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) {
          const m = JSON.parse(line);
          answers.set(m.id, m);
        }
      }
    });
    const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    send({ id: 2, method: "tools/list", params: {} });
    const end = Date.now() + 10_000;
    while (!answers.has(2) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(answers.get(2).result.tools.map((t) => t.name), ["js", "js_reset"]);
    assert.equal(existsSync(sock), false);
    send({ id: 3, method: "tools/call", params: { name: "js", arguments: { code: 'await cua.getApp("TextEdit")' } } });
    while (!answers.has(3) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.match(JSON.stringify(answers.get(3).result), /MOSS Screen is not ready\. While MOSS's window asks the person/);
    assert.equal(existsSync(sock), false);
  } finally {
    child.kill("SIGTERM");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("after a permission went, what cleans up still goes through: the clipboard, the sign and Stop", async () => {
  const { createMacosBackend } = await import("../src/backends/macos.mjs");
  const { createPill } = await import("../src/pill.mjs");
  const { Sky } = await import("../src/sky.mjs");
  const app = { id: "com.example.Notes", displayName: "Notes", path: "/Notes.app", pid: 7, isRunning: true };
  const window = { x: 0, y: 0, width: 100, height: 100, screenX: 0, screenY: 0 };
  let board = "what the person copied";
  let sign = null;
  const fake = fakeClient({ accessibility: true, screenRecording: true });
  const plain = fake.request;
  const answers = {
    ensure_app: () => ({ app }),
    tree: () => ({ snapshot: { window, nodes: [{ index: 0, role: "AXWindow", name: "Notes", bounds: window }] } }),
    clipboard_get: () => ({ text: board, format: "text" }),
    clipboard_set: ({ text }) => { board = text; return { ok: true }; },
    pill: ({ owner, seconds }) => { sign = owner == null ? null : seconds; return { applied: true }; },
    // The person turns the permission off just before the key.
    press_key: () => { fake.state.accessibility = false; throw new SkyError("no_focused_element", "No focused text element in the target app"); },
    type_text: () => { fake.state.accessibility = false; throw new SkyError("no_focused_element", "The app took no more keys.", { typed: { count: 3, of: 8 } }); },
  };
  fake.connected = true;
  fake.waiting = () => new Map([[4, { cmd: "type_text" }]]);
  fake.request = async (cmd, params) => { const done = await plain(cmd, params); return answers[cmd] ? answers[cmd](params ?? {}) : done; };
  const backend = createMacosBackend({ client: guardGrants(fake, { dontLaunch: true, hostName: "MOSS Screen" }) });
  const sky = new Sky(backend, { sleep: async () => {} });
  await sky.get_app_state({ app: app.id, capture: false });
  const pill = createPill(backend);
  const call = { session: "one", meta: {} };
  await pill.claim(call);
  assert.equal(sign, 24 * 3600);
  await assert.rejects(sky.paste({ app: app.id, text: "from the script", format: "text" }), { code: "permission_missing" });
  assert.equal(board, "what the person copied");
  assert.equal(sky.clipboardDirty, null);
  // Another call still types: Stop reaches the helper, and so do the keys that are let go at the end.
  await backend.stopActs();
  assert.deepEqual(fake.calls.at(-1), { cmd: "stop_act", acts: [4] });
  await sky.turnEnded();
  assert.equal(fake.calls.at(-1).cmd, "release_keys");
  pill.ended("one");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sign, null);
  // A text that broke off is said to be there in part.
  fake.state.accessibility = true;
  await assert.rejects(sky.type_text({ app: app.id, text: "12345678" }), (error) => error.code === "permission_missing" && /3 of 8 characters were typed before that\. Look before typing the rest\.$/.test(error.message) && !/Nothing was done/.test(error.message));
});
