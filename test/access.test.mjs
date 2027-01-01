// Asking the person through the host before an app, their own browser, or their mouse and keyboard is used,
// and foreground mode. The host here is the memory one in src/access.mjs, behind a real MCP connection.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { Duplex, PassThrough } from "node:stream";
import test from "node:test";
import { ACCESS_META, accessAnswer, accessRequest, createMemoryAccessHost } from "../src/access.mjs";
import { isOffLimits, noteFor } from "../src/app-rules.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { SocketClient } from "../src/backends/driver-client.mjs";
import { createMacosBackend } from "../src/backends/macos.mjs";
import { SkyError } from "../src/errors.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { startClock } from "../src/repl/session.mjs";
import { Sky } from "../src/sky.mjs";
import { pngSize } from "../src/png.mjs";

const DECLARED = { experimental: { [ACCESS_META]: { version: 1 } } };
const NOTES = "com.opensky.Notes";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect({ person = () => "later", readOnly, capabilities = DECLARED, host = "moss", openBrowser, accessWaitMs, reply, extension, freeWatch, platform, backend = createMemoryBackend() } = {}) {
  if (platform) backend.platform = platform;
  const sky = new Sky(backend, { sleep: async () => {}, now: () => 0 });
  const store = createMemoryAccessHost(person, { readOnly });
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = new Map();
  const asked = [];
  const notices = [];
  const send = (message) => input.write(encodeMessage(message));
  const parser = createFrameParser(async (message) => {
    if (message.method === "elicitation/create") {
      const request = message.params._meta?.[ACCESS_META];
      asked.push(message.params);
      const answer = reply ? await reply(message.params) : await store.ask(request);
      const result = typeof answer === "object" ? answer : { action: { allow: "accept", refuse: "decline", later: "cancel" }[answer] };
      send({ jsonrpc: "2.0", id: message.id, result });
      return;
    }
    if (message.method) notices.push(message);
    replies.get(message.id)?.(message);
  });
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({ input, output, sky, host, openBrowser, accessWaitMs, extension, freeWatch });
  let seq = 1000;
  const request = (method, params) => new Promise((resolve) => {
    const id = ++seq;
    replies.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
  const hello = await request("initialize", { protocolVersion: "2025-06-18", capabilities, clientInfo: { name: "test", version: "0" } });
  const js = async (code, { session = "s1", ...args } = {}) => {
    const response = await request("tools/call", { name: "js", arguments: { code, ...args }, ...(session ? { _meta: { "moss/session": session } } : {}) });
    const content = response.result.content;
    return { error: response.result.isError, text: content.filter((item) => item.type === "text").map((item) => item.text).join("\n"), images: content.filter((item) => item.type === "image").length };
  };
  const events = (type) => backend.events.filter((event) => event.type === type);
  return { backend, sky, store, asked, notices, hello, js, request, send, events, close: () => attached.close() };
}

async function using(options, run) {
  const mcp = await connect(options);
  try { await run(mcp); } finally { mcp.close(); }
}

function lockedMac() {
  const backend = createMemoryBackend();
  backend.platform = "macos";
  backend.login = { locked: true, stamp: "one" };
  backend.lockState = async () => ({ ...backend.login });
  backend.lockedState = async (query, expected, stamp, file, pictureOnly) => {
    const app = await backend.identifyApp(query);
    assert.equal(app.id, expected.id);
    assert.deepEqual(backend.login, { locked: true, stamp });
    backend.configure(app.id, { isRunning: true });
    backend.events.push({ type: "locked_read", picture: Boolean(file), pictureOnly });
    if (file) await writeFile(file, Buffer.from([255, 216, 255, 217]));
    const menus = [{ names: ["File", "New"], path: [2, 0, 0], enabled: true },
      { names: ["Edit", "Undo"], path: [3, 0, 0], enabled: false }];
    return { stamp, app, menus, title: "Test", fileWritten: Boolean(file), width: 40, height: 20 };
  };
  backend.pressLockedMenu = async (id, menu) => backend.events.push({ type: "menu", id, menu });
  return backend;
}

const latestQuestion = (mcp) => mcp.asked.at(-1)._meta[ACCESS_META];
const SIGNED = { experimental: { [ACCESS_META]: { version: 1, stopped: true, aside: true } } };
const menuNumber = (reply) => {
  assert.equal(reply.error, false, reply.text);
  const match = /^(\d+) menu item "File > New"$/m.exec(reply.text);
  assert.ok(match, reply.text);
  return Number(match[1]);
};

test("the host's Stop opt-in, modules and locked app support coexist in access v1", () =>
  using({ backend: lockedMac(), capabilities: SIGNED }, async (mcp) => {
    assert.deepEqual(mcp.hello.result.capabilities.experimental[ACCESS_META],
      { version: 1, stopped: true, modules: true, locked: true });
    assert.equal(mcp.backend.events.length, 0);
  }));

test("a host with the pill opens an app, looks and presses a menu behind the lock without claiming the screen", () =>
  using({ backend: lockedMac(), capabilities: SIGNED, person: () => "always" }, async (mcp) => {
    assert.equal((await mcp.backend.identifyApp("Notes")).isRunning, false);
    menuNumber(await mcp.js("const a = await cua.getApp('Notes')"));
    assert.equal((await mcp.backend.identifyApp("Notes")).isRunning, true);
    const picture = await mcp.js("await a.getAXStateAndScreenshot()");
    assert.equal(picture.images, 1);
    const n = menuNumber(picture);
    const press = await mcp.js("await a.click(" + n + ")");
    assert.equal(press.error, false, press.text);
    assert.deepEqual(mcp.asked.map((q) => q._meta[ACCESS_META].locked), [true, true, true]);
    assert.deepEqual(mcp.backend.events.map((e) => e.type), ["locked_read", "locked_read", "menu"]);
    for (const code of ["await a.pressKey('a')", "await cua.screen.pressKey('b')", "await cua.screen.getScreenshot()"]) {
      const refused = await mcp.js(code);
      assert.equal(refused.error, true);
      assert.match(refused.text, /Mac is locked/);
      assert.equal("locked" in latestQuestion(mcp), false);
    }
    assert.deepEqual(mcp.backend.events.map((e) => e.type), ["locked_read", "locked_read", "menu"]);
  }));

test("real input waits for a confirmed sign and the Mac must still be unlocked when the answer comes", async () => {
  for (const outcome of ["confirmed", "declined", "locked"]) {
    const backend = lockedMac();
    backend.login = { locked: false, stamp: "open" };
    let acknowledge, entered;
    const waiting = new Promise((resolve) => { entered = resolve; });
    const sign = new Promise((resolve) => { acknowledge = resolve; });
    backend.pill = async (state) => { entered(state); return sign; };
    await using({ backend, capabilities: SIGNED, person: () => "always" }, async (mcp) => {
      const pending = mcp.js("await cua.screen.pressKey('x')");
      const state = await waiting;
      assert.equal(state.openStamp, "open");
      assert.equal(mcp.events("screen").length, 0);
      if (outcome === "locked") backend.login = { locked: true, stamp: "closed" };
      acknowledge({ applied: outcome !== "declined" });
      const row = await pending;
      assert.equal(row.error, outcome !== "confirmed", row.text.slice(-240));
      if (outcome === "locked") assert.match(row.text, /lock state changed/);
      if (outcome === "declined") assert.match(row.text, /The sign that says who uses the screen couldn't be shown\. Nothing was done\./);
      assert.deepEqual(mcp.events("screen").map((e) => e.owner), outcome === "confirmed" ? [state.owner] : []);
    });
  }
});

test("after a lost sign a locked read and menu press wait only for nobody, never for a screen claim", { timeout: 5000 }, async () => {
  // The actual Mac transport and MOSS worker, with a stream in place of each helper socket.
  const app = { id: NOTES, pid: 400, displayName: "Notes", isRunning: true };
  const item = { names: ["File", "New"], path: [2, 0, 0], enabled: true };
  const connections = [];
  let clear;
  const clearing = new Promise((resolve) => { clear = resolve; });
  const client = new SocketClient({ connect() {
    const heard = [];
    connections.push(heard);
    const locked = connections.length > 1;
    const socket = new Duplex({
      read() {},
      write(line, _, done) {
        const m = JSON.parse(String(line));
        heard.push(m);
        done();
        const reply = (result) => this.push(JSON.stringify({ id: m.id, ok: true, result }) + "\n");
        if (m.cmd === "pill") {
          if (m.owner) { this.destroy(); return; }
          clear(() => reply({ applied: true }));
          return;
        }
        if (m.cmd === "app_lock") reply({ locked, stamp: locked ? "closed" : "open" });
        else if (m.cmd === "screen_info") reply({ displays: [{ id: 1, main: true, width: 800, height: 600 }] });
        else if (m.cmd === "identify_app") reply({ app });
        else if (m.cmd === "locked_app_state") reply({ app, stamp: "closed", menus: [item] });
        else reply({});
      },
    });
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  } });
  const backend = createMacosBackend({ client });
  try {
    await using({ backend, capabilities: SIGNED, person: () => "always" }, async (mcp) => {
      const lost = await mcp.js("await cua.screen.getState()");
      assert.equal(lost.error, true);
      assert.ok(connections[0].at(-1).owner);
      const pending = mcp.js("const a = await cua.getApp('Notes')");
      const acknowledge = await clearing;
      const heard = connections[1];
      assert.deepEqual(heard.map((m) => m.cmd), ["pill"]);
      assert.deepEqual(Object.keys(heard[0]).sort(), ["cmd", "id", "number"]);
      assert.ok(heard[0].number > connections[0].at(-1).number);
      acknowledge();
      const n = menuNumber(await pending);
      const pressed = await mcp.js("await a.click(" + n + ")");
      assert.equal(pressed.error, false, pressed.text);
      assert.equal(connections.length, 2);
      assert.equal(heard[1].cmd, "app_lock");
      assert.deepEqual(heard.filter((m) => !["app_lock", "identify_app"].includes(m.cmd)).map((m) => m.cmd),
        ["pill", "locked_app_state", "locked_menu"]);
      assert.deepEqual(heard.at(-1).item, item);
      assert.equal(heard.at(-1).stamp, "closed");
      assert.equal(client.signed, null);
    });
  } finally { await client.close(); }
});

test("a Mac that locks while an attached app asks for the keyboard never requests a sign", async () => {
  const backend = lockedMac();
  backend.login = { locked: false, stamp: "open" };
  const attempts = [];
  backend.pressKey = async ({ keys }) => {
    attempts.push(keys);
    backend.login = { locked: true, stamp: "closed" };
    throw new SkyError("needs_screen", "Needs the keyboard.");
  };
  await using({ backend, person: () => "always", capabilities: SIGNED }, async (mcp) => {
    const row = await mcp.js("const a = await cua.getApp('Notes'); await a.pressKey('w')");
    assert.match(row.text, /lock state changed/);
    assert.deepEqual(attempts, ["ask"]);
    assert.equal(mcp.events("pill").length, 0);
  });
});

test("consecutive acts in a single script cannot reuse a claim across a lock and unlock", async () => {
  const backend = lockedMac();
  backend.login = { locked: false, stamp: "one" };
  const input = backend.screenInput;
  backend.screenInput = async (act) => {
    await input(act);
    backend.login = { locked: false, stamp: "two" };
  };
  await using({ backend, person: () => "always", capabilities: SIGNED }, async (mcp) => {
    const row = await mcp.js("await cua.screen.pressKey('a'); await cua.screen.pressKey('b')");
    assert.equal(row.error, false, row.text.slice(-240));
    const [first, second] = mcp.events("screen");
    assert.ok(first.owner && second.owner && second.owner > first.owner);
    assert.deepEqual(mcp.events("pill").map(({ state }) => [state.openStamp, state.owner]),
      [["one", first.owner], ["two", second.owner], ["two", second.owner]]);
  });
});

test("a locked Mac lists only menus, takes pictures on request and presses a fresh menu item", () =>
  using({ backend: lockedMac(), person: () => "session" }, async (mcp) => {
    assert.deepEqual(mcp.hello.result.capabilities.experimental[ACCESS_META], { version: 1, modules: true, locked: true });
    const opened = await mcp.js("const a = await cua.getApp('Notes')");
    const old = menuNumber(opened);
    assert.equal(opened.images, 0);
    assert.doesNotMatch(opened.text, /alpha beta/);
    assert.deepEqual(latestQuestion(mcp), { version: 1, kind: "app", id: NOTES, name: "Notes", system: "mac", action: "get_app_state", session: "s1", locked: true });
    const both = await mcp.js("await a.getAXStateAndScreenshot()");
    const current = menuNumber(both);
    assert.notEqual(current, old);
    assert.match(both.text, /Mac is locked.*window picture.*menus.*cannot read.*click or type/);
    for (const said of [opened, both]) assert.match(said.text, /don't ask the person in words: try it \(a click on the picture, or cua\.screen\), and they get a card that unlocks the Mac/);
    assert.equal(both.images, 1);
    assert.equal((await mcp.js("await a.getScreenshot()")).images, 1);
    assert.match((await mcp.js("await a.click(" + old + ")")).text, /Mac is locked/);
    assert.equal("locked" in latestQuestion(mcp), false);
    const pressed = await mcp.js("await a.click(" + current + ")");
    assert.equal(pressed.error, false, pressed.text);
    assert.equal(pressed.images, 0);
    assert.equal(latestQuestion(mcp).action, "click");
    assert.equal(latestQuestion(mcp).locked, true);
    assert.deepEqual(mcp.events("menu").map(({ id, menu }) => [id, menu.pid, menu.item.names]), [[NOTES, 400, ["File", "New"]]]);
    assert.deepEqual(mcp.events("locked_read").map((r) => [r.picture, r.pictureOnly]), [[false, false], [true, false], [true, true]]);
    assert.equal(mcp.events("release_keys").length, 0);
    const state = await mcp.js("const s = await cua.computer.get_app_state({ app:'Notes' }); nodeRepl.write([s.text, !!s.screenshot.url])");
    assert.equal(state.error, false, state.text);
    assert.match(state.text, /Mac is locked/);
    assert.match(state.text, /true/);
    assert.equal(latestQuestion(mcp).locked, true);
  }));

test("other acts are asked unmarked and refused while locked, including a point, a key and the whole screen", () =>
  using({ backend: lockedMac(), person: () => "always" }, async (mcp) => {
    const n = menuNumber(await mcp.js("const a = await cua.getApp('Notes')"));
    for (const code of [
      "a.click([10,12])", "a.click(" + (n + 1) + ")", "a.click(" + n + ",{mouseButton:'right'})",
      "a.click(" + n + ",{clickCount:2})", "a.drag([1,1],[3,4])", "a.typeText('abc'," + n + ")",
      "a.typeText('a')", "a.paste('a',{format:'text'})", "a.pressKey('x')", "a.scroll([4,8],'down',1)",
      "a.setValue(2,'a')", "a.selectText(2,'a')", "a.performSecondaryAction(2,'show menu')",
      "cua.computer.click({app:'Notes',x:10,y:12})", "cua.screen.getScreenshot()", "cua.screen.pressKey('a')",
    ]) {
      const before = mcp.asked.length;
      const row = await mcp.js("await " + code);
      assert.equal(row.error, true, code);
      assert.match(row.text, /Mac is locked/, code + " " + row.text);
      assert.equal(mcp.asked.length, before + 1, code);
      assert.equal("locked" in latestQuestion(mcp), false, code);
    }
    assert.deepEqual(mcp.backend.events.map((e) => e.type), ["locked_read"]);
  }));

test("refusal, read-only, off-limits and hosts without app access still decide before any locked operation", async () => {
  await using({ backend: lockedMac(), person: () => "refuse" }, async (mcp) => {
    assert.match((await mcp.js("await cua.getApp('Notes')")).text, /Mac is locked, and this isn't allowed while it is\. Nothing was done\. .*can still look at an app that is allowed then.*ask the person to unlock the Mac\.$/);
    assert.equal(mcp.backend.events.length, 0);
    mcp.backend.configure("Notes", { id: "com.waifucave.moss" });
    assert.match((await mcp.js("await cua.getApp('Notes')")).text, /off limits/);
    assert.equal(mcp.asked.length, 1);
  });
  await using({ backend: lockedMac(), person: () => "always", readOnly: () => true }, async (mcp) => {
    const n = menuNumber(await mcp.js("const a = await cua.getApp('Notes')"));
    assert.match((await mcp.js("await a.click(" + n + ")")).text, /this isn't allowed while it is\. Nothing was done/);
    assert.equal(mcp.events("menu").length, 0);
  });
  await using({ backend: lockedMac(), capabilities: {} }, async (mcp) => {
    assert.equal(mcp.hello.result.capabilities.experimental, undefined);
    assert.match((await mcp.js("await cua.getApp('Notes')")).text, /host must allow/);
    assert.equal(mcp.backend.events.length, 0);
  });
});

test("a change during a card or between calls invalidates window and menu numbers, even after a second lock", async () => {
  const backend = lockedMac();
  backend.login = { locked: false, stamp: "open" };
  let change;
  await using({ backend, reply: () => {
    if (change) { backend.login = change; change = null; }
    return "allow";
  } }, async (mcp) => {
    const open = await mcp.js("const a = await cua.getApp('Notes')");
    assert.match(open.text, /alpha beta/);
    assert.equal("locked" in latestQuestion(mcp), false);
    change = { locked: true, stamp: "locked" };
    assert.match((await mcp.js("await a.click(2)")).text, /lock state changed/);
    assert.equal(mcp.events("click").length, 0);
    const n = menuNumber(await mcp.js("await a.getAXState()"));
    assert.ok(n > 2);
    assert.match((await mcp.js("await a.click(2)")).text, /Mac is locked/);
    backend.login = { locked: true, stamp: "again" };
    assert.match((await mcp.js("await a.click(" + n + ")")).text, /Mac is locked/);
    assert.equal("locked" in latestQuestion(mcp), false);
    const latest = menuNumber(await mcp.js("await a.getAXState()"));
    change = { locked: false, stamp: "back" };
    assert.match((await mcp.js("await a.click(" + latest + ")")).text, /lock state changed/);
    assert.equal(mcp.events("menu").length, 0);
    assert.match((await mcp.js("await a.click(2)")).text, /Read the app again/);
    assert.match((await mcp.js("await a.getAXState()")).text, /alpha beta/);
    assert.equal((await mcp.js("await a.click(2)")).error, true);
    assert.equal(mcp.events("click").length, 0);
  });
});

test("a second session's read of the same app means the first session must read its menus again", () =>
  using({ backend: lockedMac(), person: () => "always" }, async (mcp) => {
    const n = menuNumber(await mcp.js("const a = await cua.getApp('Notes')"));
    const other = menuNumber(await mcp.js("const b = await cua.getApp('Notes')", { session: "s2" }));
    assert.match((await mcp.js("await a.click(" + n + ")")).text, /Another session/);
    assert.equal(mcp.events("menu").length, 0);
    assert.equal((await mcp.js("await b.click(" + other + ")", { session: "s2" })).error, false);
    assert.equal(mcp.events("menu").length, 1);
    assert.equal(latestQuestion(mcp).session, "s2");
  }));

test("Stop reaches an in-flight locked read and no following menu press is sent", { timeout: 5000 }, async () => {
  const backend = lockedMac();
  let started, finish, stopped = false;
  const entered = new Promise((resolve) => { started = resolve; });
  backend.lockedState = () => new Promise((resolve) => { finish = resolve; started(); });
  backend.stopActs = async () => { stopped = true; finish({}); };
  await using({ backend, person: () => "always" }, async (mcp) => {
    mcp.send({ jsonrpc: "2.0", id: 43000, method: "tools/call", params: {
      name: "js", _meta: { "moss/session": "s1" }, arguments: { code: "const a = await cua.getApp('Notes'); await a.click(0)" },
    } });
    await entered;
    mcp.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 43000 } });
    const next = await mcp.js("nodeRepl.write(typeof a)");
    assert.equal(stopped, true);
    assert.match(next.text, /undefined$/);
    assert.equal(mcp.events("menu").length, 0);
  });
});

test("no ordinary tree is returned if the Mac locks during a read", async () => {
  const backend = lockedMac();
  backend.login = { locked: false, stamp: "open" };
  const tree = backend.tree;
  backend.tree = async (...args) => {
    const result = await tree(...args);
    backend.login = { locked: true, stamp: "one" };
    return result;
  };
  await using({ backend, person: () => "always" }, async (mcp) => {
    const row = await mcp.js("await cua.getApp('Notes')");
    assert.equal(row.error, true);
    assert.match(row.text, /lock state changed/);
    assert.doesNotMatch(row.text, /alpha beta/);
    menuNumber(await mcp.js("await cua.getApp('Notes')"));
  });
});

test("Codex keeps its ordinary app path and does not ask about the lock", async () => {
  const backend = lockedMac();
  let probes = 0;
  backend.lockState = () => { probes++; return backend.login; };
  await using({ host: "codex", capabilities: { ...DECLARED, elicitation: { form: {} } }, backend, reply: () => "allow" }, async (mcp) => {
    assert.equal(mcp.hello.result.capabilities.experimental, undefined);
    const open = await mcp.js("await cua.getApp('Notes')");
    assert.equal(open.error, false, open.text);
    assert.match(open.text, /alpha beta/);
    assert.equal(probes, 0);
    assert.deepEqual(mcp.asked.map((q) => q._meta.tool_name), ["js", "get_app_state"]);
  });
});

test("attaching to an app asks once, and later calls in the session go through without a card", () => using({ person: () => "session" }, async (mcp) => {
  const first = await mcp.js("const app = await cua.getApp('Notes'); await app.click(2);");
  assert.equal(first.error, false, first.text);
  const later = await mcp.js("await app.typeText('hi'); await app.getAXState(); await app.getScreenshot(); await cua.computer.press_key({ app: 'Notes', key: 'a' });");
  assert.equal(later.error, false, later.text);
  assert.equal(mcp.store.cards.length, 1);
  assert.deepEqual(mcp.store.cards[0], { version: 1, kind: "app", id: NOTES, name: "Notes", system: "linux", action: "get_app_state", session: "s1" });
  assert.equal(mcp.asked[0].message, 'Allow "Notes" to be used?');
}));

test("the answer outlives a reset of the runtime, but not the session it was given in", () => using({ person: () => "session" }, async (mcp) => {
  await mcp.js("await cua.getApp('Notes')");
  await mcp.request("tools/call", { name: "js_reset", arguments: {}, _meta: { "moss/session": "s1" } });
  assert.equal((await mcp.js("await cua.getApp('Notes')")).error, false);
  assert.equal(mcp.store.cards.length, 1);
  await mcp.js("await cua.getApp('Notes')", { session: "s2" });
  assert.deepEqual(mcp.store.cards.map((card) => card.session), ["s1", "s2"]);
}));

test("allow once lasts until the turn ends; always allow lasts for every session", async () => {
  const answers = ["once", "always"];
  await using({ person: () => answers.shift() }, async (mcp) => {
    await mcp.js("const app = await cua.getApp('Notes')");
    await mcp.js("await app.click(2)");
    assert.equal(mcp.store.cards.length, 1);
    mcp.store.endTurn("s1");
    await mcp.js("await app.click(2)");
    assert.equal(mcp.store.cards.length, 2);
    mcp.store.endSession("s1");
    assert.equal((await mcp.js("await cua.getApp('Notes')", { session: "s2" })).error, false);
    assert.equal(mcp.store.cards.length, 2);
    assert.deepEqual(mcp.store.rows(), [{ id: NOTES, kind: "app", name: "Notes", answer: "always" }]);
  });
});

test("a refused app is not opened, not touched and not asked for again, and the list shows it", () => using({ person: () => "refuse" }, async (mcp) => {
  const refused = await mcp.js("await cua.getApp('Notes')");
  assert.equal(refused.error, true);
  assert.match(refused.text, /does not allow you to use "Notes"/);
  for (const code of ["await cua.getApp('Notes')", "await cua.computer.click({ app: 'Notes', element_index: 2 })", "await cua.computer.get_app_state({ app: 'Notes' })"]) {
    assert.match((await mcp.js(code)).text, /does not allow/, code);
  }
  assert.equal(mcp.store.cards.length, 1);
  assert.deepEqual(mcp.backend.events.filter((event) => event.type !== "release_keys"), []);
  assert.equal(mcp.store.rows()[0].answer, "refuse");
}));

test("a change in settings counts from the next call", () => using({ person: () => "always" }, async (mcp) => {
  await mcp.js("const app = await cua.getApp('Notes')");
  mcp.store.set(NOTES, "refuse");
  assert.match((await mcp.js("await app.click(2)")).text, /does not allow/);
  assert.equal(mcp.events("click").length, 0);
  mcp.store.set(NOTES, "always");
  assert.equal((await mcp.js("await app.click(2)")).error, false);
  mcp.store.set(NOTES, "ask");
  await mcp.js("await app.click(2)");
  assert.equal(mcp.store.cards.length, 2);
}));

test("name, path, identifier and their case are one app, and an app that does not exist is not asked for", () => using({ person: () => "session" }, async (mcp) => {
  mcp.sky.backend.identifyApp = async (query) => (/^(notes|com\.opensky\.notes|\/applications\/notes\.app)$/i.test(query)
    ? { id: NOTES, displayName: "Notes", path: "/Applications/Notes.app", isRunning: false } : null);
  for (const query of ["Notes", "notes", NOTES, NOTES.toLowerCase(), "/Applications/Notes.app", "/applications/notes.app"]) {
    const opened = await mcp.js(`await cua.getApp(${JSON.stringify(query)})`);
    assert.equal(opened.error, false, `${query}: ${opened.text}`);
  }
  assert.equal(mcp.store.cards.length, 1);
  for (const query of ["No Such App", "com.example.missing", "/Applications/Missing.app", "/Applications/../Applications/Missing.app"]) {
    assert.match((await mcp.js(`await cua.getApp(${JSON.stringify(query)})`)).text, /Invalid app/, query);
  }
  assert.equal(mcp.store.cards.length, 1);
}));

test("a bad argument is refused before the person is asked", () => using({ person: () => "session" }, async (mcp) => {
  await mcp.js("const app = await cua.getApp('Notes')");
  mcp.store.set(NOTES, "ask");
  assert.equal((await mcp.js("await app.click('two')")).error, true);
  assert.equal((await mcp.js("await app.pressKey('shift')")).error, true);
  assert.equal(mcp.store.cards.length, 1);
}));

test("the time a person takes to answer is not counted as the call's own time", async () => {
  await using({ person: () => pause(600).then(() => "session") }, async (mcp) => {
    const slow = await mcp.js("const app = await cua.getApp('Notes'); nodeRepl.write('done')", { timeout_ms: 400 });
    assert.equal(slow.error, false, slow.text);
    assert.match(slow.text, /done$/);
    const stuck = await mcp.js("await new Promise(() => {})", { timeout_ms: 200 });
    assert.match(stuck.text, /timed out/);
  });
  let fired = 0;
  const clock = startClock(60, () => { fired += 1; });
  const one = clock.hold();
  const two = clock.hold();
  one(); one();
  await pause(120);
  assert.equal(fired, 0, "held twice, released once");
  two();
  await pause(120);
  assert.equal(fired, 1);
});

test("no answer yet: the call ends in plain words, other sessions go on, and the later answer counts", async () => {
  let answer = "later";
  await using({ person: (request) => (request.session === "s1" ? answer : "session") }, async (mcp) => {
    const waiting = await mcp.js("await cua.getApp('Notes')");
    assert.match(waiting.text, /has not answered yet/);
    assert.equal(mcp.events("launch").length, 0);
    assert.equal((await mcp.js("await cua.getApp('Notes')", { session: "s2" })).error, false);
    answer = "session";
    assert.equal((await mcp.js("await cua.getApp('Notes')")).error, false);
  });
  await using({ person: () => new Promise(() => {}), accessWaitMs: 50 }, async (mcp) => {
    assert.match((await mcp.js("await cua.getApp('Notes')")).text, /has not answered yet/);
  });
});

test("calls made together ask once", () => using({ person: () => pause(30).then(() => "session") }, async (mcp) => {
  const both = await mcp.js("await Promise.all([cua.getApp('Notes'), cua.getApp('notes')])");
  assert.equal(both.error, false, both.text);
  assert.equal(mcp.store.cards.length, 1);
}));

test("at a read-only level apps are read and never acted on, also when a read and an act come together", () => using({ person: () => "always", readOnly: () => true }, async (mcp) => {
  assert.equal((await mcp.js("const app = await cua.getApp('Notes'); await app.getScreenshot();")).error, false);
  for (const code of ["await app.click(2)", "await app.typeText('x')", "await app.setValue(1, 'x')", "await cua.computer.press_key({ app: 'Notes', key: 'a' })"]) assert.match((await mcp.js(code)).text, /does not allow/, code);
  const mixed = await mcp.js("const both = await Promise.allSettled([app.getAXState(), app.click(2)]); nodeRepl.write(both.map((item) => item.status).join());");
  assert.match(mixed.text, /fulfilled,rejected$/);
  await mcp.js("await cua.screen.getScreenshot()");
  assert.match((await mcp.js("await cua.screen.click([1, 1])")).text, /does not allow/);
  assert.deepEqual(mcp.backend.events.filter((event) => !["release_keys", "launch", "pill"].includes(event.type)), []);
}));

test("only a clear yes is a yes", async () => {
  assert.equal(accessAnswer({ result: { action: "accept" } }), "allow");
  assert.equal(accessAnswer({ result: { action: "decline" } }), "refuse");
  for (const odd of [undefined, {}, { result: {} }, { result: { action: "ACCEPT" } }, { result: { action: true } }, { error: { message: "x" } }]) assert.equal(accessAnswer(odd), "later");
  await using({ reply: () => ({ action: "yes" }) }, async (mcp) => {
    assert.match((await mcp.js("await cua.getApp('Notes')")).text, /has not answered yet/);
    assert.equal(mcp.events("launch").length, 0);
  });
});

test("the session comes from the host's call, not from the code; a call without one says so; long names are cut", async () => {
  await using({ person: () => "session" }, async (mcp) => {
    await mcp.js("await cua.getApp('Notes', { session: 's9', _meta: { 'moss/session': 's9' } })");
    await mcp.js("await cua.getApp('Notes')", { session: null });
    assert.deepEqual(mcp.store.cards.map((card) => card.session), ["s1", null]);
  });
  assert.equal(accessRequest({ kind: "app", id: "x".repeat(5000), name: "y".repeat(5000) }).id.length, 512);
});

test("to a host that asks, OpenSky confirms that it will ask and says whether js has modules; to any other it says nothing", async () => {
  async function initialize(capabilities, options = {}) {
    const input = new PassThrough();
    const output = new PassThrough();
    const answered = new Promise((resolve) => output.on("data", createFrameParser(resolve)));
    const attached = await attachMcp({ input, output, sky: new Sky(createMemoryBackend(), { sleep: async () => {} }), host: "moss", ...options });
    input.write(encodeMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities, clientInfo: { name: "test", version: "0" } } }));
    const { result } = await answered;
    attached.close();
    return result.capabilities.experimental;
  }
  assert.deepEqual(await initialize(DECLARED), { [ACCESS_META]: { version: 1, modules: true } });
  assert.deepEqual(await initialize(DECLARED, { modules: false }), { [ACCESS_META]: { version: 1, modules: false } });
  assert.equal(await initialize({}), undefined);
});

test("a host that does not ask for access is asked nothing, and has no foreground mode", async () => {
  for (const capabilities of [{}, { elicitation: { form: {} } }, { experimental: { [ACCESS_META]: { version: 2 } } }, { experimental: { [ACCESS_META]: true } }]) {
    await using({ capabilities }, async (mcp) => {
      assert.equal((await mcp.js("const app = await cua.getApp('Notes'); await app.click(2)")).error, false);
      assert.match((await mcp.js("await cua.screen.getScreenshot()")).text, /Foreground mode is not available here/);
      assert.equal(mcp.asked.length, 0);
    });
  }
});

test("foreground mode asks once for the mouse and keyboard, then works in what is on the screen", () => using({ person: () => "session" }, async (mcp) => {
  const picture = await mcp.js("await cua.screen.getScreenshot()");
  assert.equal(picture.error, false, picture.text);
  assert.equal(picture.images, 1);
  const acted = await mcp.js("await cua.screen.click([700, 500]); await cua.screen.move([10, 10]); await cua.screen.drag([1, 2], [3, 4]); await cua.screen.scroll([5, 6], 'down'); await cua.screen.pressKey('super+c'); await cua.screen.typeText('x');");
  assert.equal(acted.error, false, acted.text);
  assert.deepEqual(mcp.store.cards.map((card) => [card.kind, card.id, card.app]), [["foreground", "foreground", null]]);
  assert.equal(mcp.asked[0].message, "Allow your mouse and keyboard to be used?");
  assert.deepEqual(mcp.events("screen").map((event) => [event.kind, event.x, event.y]), [["click", 700, 500], ["move", 10, 10], ["drag", 1, 2], ["scroll", 5, 6], ["pressKey", undefined, undefined], ["typeText", undefined, undefined]]);
  assert.deepEqual(mcp.store.rows().map((row) => row.kind), ["foreground"]);
}));

test("foreground mode: an app already allowed needs no second card, a refused one stays refused", async () => {
  await using({ person: () => "session" }, async (mcp) => {
    await mcp.js("await cua.getApp('Notes')");
    mcp.backend.screen.front = "Notes";
    const seen = await mcp.js("await cua.screen.getState(); await cua.screen.click(2); await cua.screen.typeText('ok');");
    assert.equal(seen.error, false, seen.text);
    assert.match(seen.text, /In front: Notes/);
    assert.equal(mcp.store.cards.length, 1);
    assert.deepEqual(mcp.events("screen").map((event) => [event.kind, event.x, event.y]), [["click", 160, 262], ["typeText", undefined, undefined]]);
    mcp.store.set(NOTES, "refuse");
    mcp.store.set("foreground", "always");
    for (const code of ["await cua.screen.getState()", "await cua.screen.click([150, 100])", "await cua.screen.typeText('no')"]) {
      assert.match((await mcp.js(code)).text, /does not allow/, code);
    }
    assert.equal((await mcp.js("await cua.screen.click([700, 500])")).error, false);
    assert.equal(mcp.events("screen").length, 3);
  });
});

test("foreground mode waits for a person at the keyboard, and then leaves it to them", () => using({ person: () => "always" }, async (mcp) => {
  await mcp.js("await cua.screen.getScreenshot()");
  mcp.backend.screen.personActive = 3;
  assert.equal((await mcp.js("await cua.screen.click([1, 1])")).error, false);
  mcp.backend.screen.personActive = 100;
  assert.match((await mcp.js("await cua.screen.click([1, 1])")).text, /person is using the mouse or keyboard/);
  assert.equal(mcp.events("screen").length, 1);
}));

test("an attached app is left to the person while they are working in it, and only then", () => using({ person: () => "always" }, async (mcp) => {
  await mcp.js("const app = await cua.getApp('Notes')");
  mcp.backend.screen.personActive = 2;
  assert.equal((await mcp.js("await app.click(2)")).error, false, "they are working in another app");
  assert.equal(mcp.backend.screen.personActive, 2);
  mcp.backend.screen.front = "Notes";
  assert.equal((await mcp.js("await app.typeText('ok')")).error, false, "they stop after a moment");
  mcp.backend.screen.personActive = 100;
  assert.match((await mcp.js("await app.typeText('no')")).text, /person is using the mouse or keyboard/);
  assert.deepEqual(mcp.events("type").map((event) => event.text), ["ok"]);
  assert.equal((await mcp.js("await app.getAXState()")).error, false, "reading goes on");
}));

test("foreground mode never types into a password field, and puts the clipboard back after a paste", () => using({ person: () => "always" }, async (mcp) => {
  await mcp.js("await cua.getApp('Notes')");
  mcp.backend.screen.front = "Notes";
  mcp.backend.snapshot("Notes");
  mcp.backend.configure("Notes", { nodes: [{ role: "window", name: "Notes", bounds: { x: 0, y: 0, width: 320, height: 200 }, actions: [], states: [], depth: 0, parentIndex: null }, { role: "text", name: "Password", secure: true, value: "", editable: true, bounds: { x: 0, y: 0, width: 10, height: 10 }, actions: [], states: [], depth: 1, parentIndex: 0 }] });
  assert.match((await mcp.js("await cua.screen.typeText('dummy')")).text, /password field/);
  assert.equal(mcp.events("screen").length, 0);
  await mcp.js("await cua.screen.paste('text', { format: 'text' })");
  assert.equal(mcp.events("clipboard").at(-1).text, "original-clipboard");
}));

test("foreground mode: points need a picture or a read first, and stay on the display", () => using({ person: () => "always" }, async (mcp) => {
  assert.match((await mcp.js("await cua.screen.click([1, 1])")).text, /Look at the screen first/);
  await mcp.js("await cua.screen.getScreenshot()");
  assert.match((await mcp.js("await cua.screen.click([800, 1])")).text, /outside 800x600/);
  assert.match((await mcp.js("await cua.screen.getScreenshot({ display: 3 })")).text, /no display 3/);
  assert.match((await mcp.js("await cua.screen.click(4)")).text, /getState/);
  assert.equal(mcp.events("screen").length, 0);
}));

test("MOSS's own windows and the system's prompts are refused without a question, attached or in the foreground", async () => {
  for (const id of ["com.waifucave.moss", "com.waifucave.moss.code", "com.waifucave.moss.code.dev", "com.waifucave.MOSS.host", "MOSS Code.exe", "/opt/moss/moss-app", "moss-host.exe", "/opt/moss-code/resources/host/moss-host", "MOSS Code Dev.exe", "com.apple.SecurityAgent", "com.apple.UserNotificationCenter", "consent.exe"]) {
    await using({ person: () => "always" }, async (mcp) => {
      mcp.backend.configure("Notes", { id, isRunning: true });
      mcp.backend.screen.front = "Notes";
      mcp.store.set("foreground", "always");
      await mcp.js("await cua.screen.getScreenshot()");
      for (const code of ["await cua.getApp('Notes')", "await cua.computer.click({ app: 'Notes', element_index: 2 })", "await cua.screen.getState()", "await cua.screen.click([150, 100])", "await cua.screen.typeText('yes')", "await cua.screen.pressKey('Return')", "await cua.screen.drag([700, 500], [150, 100])"]) {
        assert.match((await mcp.js(code)).text, /off limits/, `${id}: ${code}`);
      }
      assert.equal(mcp.store.cards.length, 0, id);
      assert.equal(mcp.events("screen").length + mcp.events("click").length, 0, id);
      assert.equal((await mcp.js("await cua.screen.click([700, 500])")).error, false, "elsewhere on the screen goes on");
    });
  }
  await using({ capabilities: {} }, async (mcp) => {
    mcp.backend.configure("Notes", { id: "com.waifucave.moss" });
    assert.match((await mcp.js("await cua.getApp('Notes')")).text, /off limits/, "also for a host that does not ask");
  });
});

test("a Mac's crash alert is seen and clicked, attached or in the foreground; the same program without the driver's word for it is the person's", async () => {
  const id = "com.apple.UserNotificationCenter", alert = "an alert that BlueStacks quit unexpectedly";
  await using({ person: () => "always" }, async (mcp) => {
    mcp.backend.configure("Notes", { id, isRunning: true, alert });
    mcp.backend.screen.front = "Notes";
    mcp.backend.screen.alerts = [alert];
    assert.match((await mcp.js("await cua.screen.getScreenshot()")).text, /There is an alert that BlueStacks quit unexpectedly\. Its buttons can be clicked here/);
    assert.match((await mcp.js("nodeRepl.write(await cua.screen.getState())")).text, /There is an alert that BlueStacks quit unexpectedly/);
    assert.equal((await mcp.js("await cua.screen.click([150, 100])")).error, false);
    assert.equal(mcp.events("screen").length, 1);
    const read = await mcp.js("const app = await cua.getApp('Notes'); await app.click(2)");
    assert.equal(read.error, false, read.text);
    assert.equal(mcp.store.cards.find((card) => card.kind === "app" || card.id === id)?.note, "It shows an alert that BlueStacks quit unexpectedly.");
    // A permission question takes its place: allowed or not, it is the person's.
    mcp.backend.configure("Notes", { alert: undefined });
    mcp.backend.screen.alerts = [];
    const before = mcp.events("screen").length;
    assert.doesNotMatch((await mcp.js("await cua.screen.getScreenshot()")).text, /There is/);
    for (const code of ["await cua.screen.click([150, 100])", "await cua.screen.typeText('yes')", "await cua.getApp('Notes')", "await cua.screen.getState()"]) assert.match((await mcp.js(code)).text, /off limits/, code);
    assert.equal(mcp.events("screen").length, before);
  });
  assert.equal(isOffLimits({ id, alert }), false);
  for (const app of [{ id }, { id, alert: "" }, { id, alert: true }, { id: "com.apple.SecurityAgent", alert }, { id: "com.waifucave.moss", alert }]) assert.equal(isOffLimits(app), true, JSON.stringify(app));
});

test("an act on an app that quit since it was read says so and does not open it again", async () => {
  await using({ person: () => "session" }, async (mcp) => {
    await mcp.js("const app = await cua.getApp('Notes');");
    mcp.backend.configure("Notes", { isRunning: false });
    const before = mcp.events("launch").length;
    assert.match((await mcp.js("await app.typeText('late')")).text, /Notes is not running, so nothing was done/);
    assert.equal(mcp.events("launch").length, before);
    assert.equal((await mcp.js("await app.getAXState()")).error, false);
    assert.equal(mcp.events("launch").length, before + 1, "reading opens it");
    assert.equal(mcp.store.cards.length, 1);
  });
});

test("an app that quit is not opened again by an act while another app is in hand", async () => {
  const backend = createMemoryBackend();
  const sky = new Sky(backend, {});
  await sky.get_app_state({ app: "Notes", capture: false });
  sky.resolvedApp = { id: "com.example.other", displayName: "Other", isRunning: true };
  backend.configure("Notes", { isRunning: false });
  const before = backend.events.filter((event) => event.type === "launch").length;
  for (const name of ["Notes", "notes", "com.opensky.Notes"]) await assert.rejects(sky.type_text({ app: name, text: "late" }), /is not running, so nothing was done/);
  assert.equal(backend.events.filter((event) => event.type === "launch").length, before);
});

test("an app is not off limits because of the name it shows", async () => {
  assert.equal(isOffLimits({ id: "com.example.notes", displayName: "MOSS" }), false);
  assert.equal(isOffLimits({ id: "com.waifucave.mossy", displayName: "Mossy" }), false);
  for (const id of ["mossy.exe", "/usr/bin/moss-garden", "/home/moss/bin/notes"]) assert.equal(isOffLimits({ id }), false, id);
});

test("a terminal is asked for like any app, and the question says it can run commands", async () => {
  for (const id of ["com.apple.Terminal", "WindowsTerminal.exe", "cmd.exe", "org.gnome.Terminal", "/usr/bin/xterm"]) {
    await using({ person: () => "session" }, async (mcp) => {
      mcp.backend.configure("Notes", { id });
      assert.equal((await mcp.js("await cua.getApp('Notes')")).error, false);
      assert.deepEqual(mcp.store.cards.map((card) => card.note), ["This app can run commands."], id);
    });
  }
  assert.equal(noteFor({ id: "com.apple.TextEdit" }), null);
});

test("the person's own browser is asked for like an app; the built-in one is not", async () => {
  const fake = { tabs: { new: async () => ({ info() { return { url: "https://example.com/", title: "Example" }; }, async goto() {}, async snapshot() { return "[0] link"; }, async close() {} }), list: async () => [] } };
  await using({ person: () => "session", openBrowser: async () => fake }, async (mcp) => {
    const built = await mcp.js("const b = await cua.browsers.get('builtin');\nconst t = await b.tabs.new('https://example.com/');\nawait t.snapshot();");
    assert.equal(built.error, false, built.text);
    assert.equal(mcp.store.cards.length, 0);
    const own = await mcp.js("const e = await cua.browsers.get('extension');\nconst u = await e.tabs.new('https://example.com/');\nawait u.snapshot();");
    assert.equal(own.error, false, own.text);
    assert.deepEqual(mcp.store.cards.map((card) => [card.kind, card.id]), [["app", "browser-extension"]]);
    mcp.store.set("browser-extension", "refuse");
    assert.match((await mcp.js("await u.snapshot()")).text, /does not allow/);
    assert.equal((await mcp.js("await u.close()")).error, false, "its own tab can still be closed");
  });
});

test("the guide tells of cards and the foreground only to a host that asks, and fits a tool description", async () => {
  for (const [capabilities, told] of [[DECLARED, true], [{}, false]]) {
    await using({ capabilities, person: () => "session" }, async (mcp) => {
      const js = (await mcp.request("tools/list")).result.tools.find((tool) => tool.name === "js");
      for (const text of [js.description, ...Object.values(js._meta["moss/descriptionByLevel"])]) {
        assert.equal(text.includes("cua.screen"), told);
        assert.equal(text.includes("@@"), false);
        assert.ok(text.length <= 8192, `${text.length}`);
      }
      assert.equal((await mcp.js("1")).text.includes("cua.screen"), told);
    });
  }
});

test("a host that asks may have an app's icon, also while its question is open; none for the mouse and keyboard or an app that isn't here", async () => {
  let open;
  let during;
  await using({ reply: async () => { during = await open(NOTES); return { action: "accept" }; } }, async (mcp) => {
    const png = async (id) => (await mcp.request("opensky/icon", { id })).result.png;
    assert.equal(Buffer.from(await png(NOTES), "base64").subarray(1, 4).toString(), "PNG");
    assert.equal(await png("foreground"), null);
    assert.equal(await png("com.example.no-such-app"), null);
    assert.equal(await png(""), null);
    assert.equal(await png(7), null);
    assert.equal(mcp.asked.length, 0);
    open = png;
    await mcp.js("await cua.getApp('Notes')");
    assert.equal(mcp.asked.length, 1);
    assert.equal(during, await png(NOTES));
  });
  await using({ capabilities: {} }, async (mcp) => {
    assert.equal((await mcp.request("opensky/icon", { id: NOTES })).error.code, -32601);
  });
});

// ---- the person's own browser as an app

const CHROME = "com.google.Chrome";
const TAKES = { experimental: { [ACCESS_META]: { version: 1, blocked: true, busy: true } } };
const until = async (done) => { for (let n = 0; n < 200 && !done(); n += 1) await pause(10); };
const withChrome = (options, run) => using({ extension: false, openBrowser: async () => ({ tabs: { new: async () => ({ info: () => ({ url: "", title: "" }), async close() {} }), list: async () => [] } }), ...options }, async (mcp) => {
  mcp.backend.configure("Notes", { id: CHROME, displayName: "Google Chrome" });
  await run(mcp);
});

test("the person's browser is an app with one card, and the direct connection is not spoken of where there is none", () => withChrome({ person: () => "session" }, async (mcp) => {
  const listed = await mcp.js("nodeRepl.write(JSON.stringify((await cua.getState()).browsers.map((browser) => browser.id)))");
  assert.match(listed.text, /\["builtin"\]$/);
  const used = await mcp.js("const chrome = await cua.getApp('Google Chrome'); await chrome.click(2); await chrome.typeText('hi');");
  assert.equal(used.error, false, used.text);
  assert.deepEqual(mcp.store.cards.map((card) => [card.id, card.also]), [[CHROME, ["browser-extension"]]]);
  const looked = await mcp.js("await cua.browsers.get('extension')");
  assert.equal(looked.error, true);
  assert.match(looked.text, /cua\.getApp\("Google Chrome"\)/);
  assert.match(looked.text, /nothing to set up, so give them no steps/);
}));

test("refusing the person's own browser refuses it as an app too, and the other way round", async () => {
  await withChrome({ person: () => "always" }, async (mcp) => {
    mcp.store.set("browser-extension", "refuse");
    for (const code of ["await cua.getApp('Google Chrome')", "await cua.computer.click({ app: 'Google Chrome', element_index: 2 })"]) assert.match((await mcp.js(code)).text, /does not allow you to use "Google Chrome"/, code);
    assert.equal(mcp.store.cards.length, 0);
    assert.equal(mcp.events("click").length + mcp.events("launch").length, 0);
  });
  await withChrome({ person: () => "always", extension: true }, async (mcp) => {
    mcp.store.set(CHROME, "refuse");
    assert.match((await mcp.js("const b = await cua.browsers.get('extension'); await b.tabs.new('https://example.com/');")).text, /does not allow you to use "your own browser"/);
    assert.equal(mcp.store.cards.length, 0);
  });
});

test("an always for one way to the browser is no yes for the other", () => withChrome({ person: () => "later" }, async (mcp) => {
  mcp.store.set("browser-extension", "always");
  assert.match((await mcp.js("await cua.getApp('Google Chrome')")).text, /has not answered yet/);
  assert.equal(mcp.store.cards.length, 1);
}));

test("a browser that can't be used is told to the host, whose answer decides what the agent is told", async () => {
  const cases = [
    ["accept", /chose MOSS's own browser instead of "Google Chrome": go on there with `cua\.browsers\.get\("builtin"\)`/],
    ["cancel", /can't be used right now.*give them no steps.*A message tells you what they chose/],
    ["decline", /does not allow you to use "Google Chrome"/],
  ];
  for (const [action, words] of cases) {
    await withChrome({ capabilities: TAKES, reply: (params) => ({ action: params._meta[ACCESS_META].kind === "app" ? "decline" : action }) }, async (mcp) => {
      assert.match((await mcp.js("await cua.getApp('Google Chrome')")).text, words, action);
      const { kind, id, name, why, session } = mcp.asked.at(-1)._meta[ACCESS_META];
      assert.deepEqual({ kind, id, name, why, session }, { kind: "blocked", id: CHROME, name: "Google Chrome", why: "refused", session: "s1" });
    });
  }
  for (const [code, why] of [["permission_missing", "permissions"], ["driver_unavailable", "permissions"], ["apps_unavailable", "unavailable"]]) {
    await withChrome({ capabilities: TAKES, reply: () => ({ action: "cancel" }) }, async (mcp) => {
      mcp.sky.backend.identifyApp = async () => { throw Object.assign(new Error("a paragraph with steps"), { code }); };
      const said = await mcp.js("await cua.getApp('chrome')");
      assert.match(said.text, /"chrome" can't be used right now/);
      assert.doesNotMatch(said.text, /paragraph with steps/);
      assert.equal(mcp.asked.at(-1)._meta[ACCESS_META].why, why);
    });
  }
});

test("another app that is refused, and a host that takes no such word, are as before", async () => {
  await using({ capabilities: TAKES, reply: () => ({ action: "decline" }) }, async (mcp) => {
    assert.match((await mcp.js("await cua.getApp('Notes')")).text, /does not allow you to use "Notes"/);
    assert.equal(mcp.asked.length, 1);
  });
  await withChrome({ person: () => "refuse" }, async (mcp) => {
    assert.match((await mcp.js("await cua.getApp('Google Chrome')")).text, /does not allow you to use "Google Chrome"/);
    assert.equal(mcp.asked.length, 1);
  });
});

test("a person using the app: the agent is told so in one line, and hears once when they have stopped", () => withChrome({ capabilities: TAKES, freeWatch: { lookMs: 10 }, reply: () => ({ action: "accept" }) }, async (mcp) => {
  await mcp.js("const chrome = await cua.getApp('Google Chrome')");
  mcp.backend.screen.front = "Google Chrome";
  mcp.backend.screen.personActive = 100;
  const kept = await mcp.js("await chrome.typeText('no')");
  assert.match(kept.text, /The person is using Google Chrome right now, and nothing was done\. Tell them in one line that you go on when they stop/);
  assert.equal(mcp.asked.at(-1)._meta[ACCESS_META].kind, "busy");
  await pause(60);
  assert.equal(mcp.notices.length, 0, "not while they are at it");
  mcp.backend.screen.personActive = 0;
  await until(() => mcp.notices.length > 0);
  await pause(60);
  assert.deepEqual(mcp.notices.map((notice) => [notice.method, notice.params._meta[ACCESS_META]]), [["notifications/opensky/free", { version: 1, id: CHROME, name: "Google Chrome", session: "s1" }]]);
  assert.equal((await mcp.js("await chrome.typeText('yes')")).error, false);
}));

test("an agent that got through by itself: the host hears that it no longer waits, and nothing where it didn't take it up", async () => {
  for (const action of ["accept", "cancel"]) {
    await withChrome({ capabilities: TAKES, freeWatch: { lookMs: 2_000 }, reply: (params) => ({ action: params._meta[ACCESS_META].kind === "busy" ? action : "accept" }) }, async (mcp) => {
      await mcp.js("const chrome = await cua.getApp('Google Chrome')");
      mcp.backend.screen.front = "Google Chrome";
      mcp.backend.screen.personActive = 100;
      assert.match((await mcp.js("await chrome.typeText('no')")).text, action === "accept" ? /right now, and nothing was done/ : /look again and go on when they stop/);
      mcp.backend.screen.personActive = 0;
      // Work elsewhere doesn't end the wait for this app.
      const other = await mcp.js("await cua.screen.getState(); await cua.screen.move([5, 5])");
      assert.equal(other.error, false, other.text);
      assert.equal(mcp.notices.length, 0);
      assert.equal((await mcp.js("await chrome.typeText('yes')")).error, false);
      await pause(200);
      assert.deepEqual(mcp.notices.map((notice) => notice.params._meta[ACCESS_META].through), action === "accept" ? [true] : []);
    });
  }
});

test("nothing an agent reads names a command, a host, or a product it doesn't know", () => withChrome({ capabilities: TAKES, reply: () => ({ action: "decline" }) }, async (mcp) => {
  const said = [mcp.hello.result.instructions, JSON.stringify((await mcp.request("tools/list")).result.tools)];
  for (const code of ["await cua.getApp('Google Chrome')", "await cua.browsers.get('extension')", "await cua.browsers.get('chrome')", "await cua.screen.getState()"]) said.push((await mcp.js(code)).text);
  assert.doesNotMatch(said.join("\n"), /opensky|winter|browser-host|native messaging|terminal|npm |popup/i);
}));

// The host's own small window over the screen while it is used (`aside`).
const ASIDE = { experimental: { [ACCESS_META]: { version: 1, aside: true } } };
/** A host whose small window lies over the screen's lower right corner until it is asked to step aside; `steps`: whether it can. */
const withSmall = (steps, run, capabilities = ASIDE) => {
  let mcp;
  const asides = [];
  return using({
    capabilities,
    reply: async (params) => {
      const request = params._meta[ACCESS_META];
      if (request.kind !== "aside") return "allow";
      asides.push(request);
      if (request.points && steps) mcp.backend.configure("Notes", { window: { ...SMALL_AT, screenX: 0, screenY: 0 } });
      return { action: "accept", content: { window: 4711 } };
    },
  }, async (made) => {
    mcp = made;
    mcp.backend.configure("Notes", { id: "com.waifucave.moss.code", isRunning: true, window: SMALL_AT });
    const pictures = [];
    const take = mcp.backend.screenPicture;
    mcp.backend.screenPicture = async (args) => { pictures.push(args.leaveOut); return take(args); };
    await run(mcp, { asides, pictures });
  });
};
/** The app in front with its numbered controls, and over them the host's window until it steps aside (`steps`). */
const covered = (steps, run) => {
  let mcp, over = false;
  const asides = [];
  return using({ capabilities: ASIDE, reply: async (params) => {
    const request = params._meta[ACCESS_META];
    if (request.kind !== "aside") return "allow";
    if (request.points) { asides.push(request); if (steps) over = false; }
    return { action: "accept", content: {} };
  } }, async (made) => {
    mcp = made;
    mcp.backend.configure("Notes", { isRunning: true });
    mcp.backend.screen.front = "Notes";
    const at = mcp.backend.screenAppAt;
    mcp.backend.screenAppAt = async (place) => (over ? { id: "com.waifucave.moss.code", displayName: "MOSS Code" } : at(place));
    const read = mcp.backend.tree;
    mcp.backend.tree = async (...args) => { const tree = await read(...args); over = true; return tree; };
    await run(mcp, asides);
  });
};
const SMALL_AT = { screenX: 400, screenY: 300, width: 380, height: 280 };

test("the host's small window is left out of a picture of the screen, by its number", () => withSmall(true, async (mcp, { asides, pictures }) => {
  assert.equal((await mcp.js("await cua.screen.getScreenshot()")).error, false);
  assert.deepEqual(pictures, [[4711]]);
  assert.deepEqual(asides.map((asked) => [asked.action, asked.session, asked.points]), [["get_screenshot", "s1", undefined]]);
}));

test("it steps aside for a click that would land on it, and the click goes to what lies there then", () => withSmall(true, async (mcp, { asides }) => {
  await mcp.js("await cua.screen.getScreenshot()");
  const clicked = await mcp.js("await cua.screen.click([500, 400])");
  assert.equal(clicked.error, false, clicked.text);
  assert.deepEqual(asides.at(-1).points, [[500, 400]]);
  assert.deepEqual(mcp.events("screen").map((event) => [event.kind, event.x, event.y, event.app]), [["click", 500, 400, null]]);
  assert.equal((await mcp.js("await cua.screen.click([600, 50])")).error, false);
  assert.equal(asides.length, 2, "an act beside it asks nothing");
}));

test("both hold for an area cut out of the display: its picture leaves the small window out, and the window is asked about the place on the screen", () => withSmall(true, async (mcp, { asides, pictures }) => {
  mcp.backend.screen.displays[0].scale = 2;
  const shot = await screenPicture(mcp, "{ area: [300,200,200,200], lock: true }");
  assert.deepEqual([shot.size, pictures], [{ width: 400, height: 400 }, [[4711]]]);
  const clicked = await mcp.js(`await cua.screen.click([390, 380, ${shot.id}])`);
  assert.equal(clicked.error, false, clicked.text);
  assert.deepEqual(asides.at(-1).points, [[495, 390]]);
  assert.deepEqual(mcp.events("screen").map((event) => [event.x, event.y, event.app]), [[495, 390, null]]);
}));

test("a numbered control under the small window: it steps aside, and the control is looked up again; a click, a scroll and a drag that ends there", async () => {
  for (const act of ["click(2)", "scroll(2, 'down')", "drag([600, 50], 2)"]) await covered(true, async (mcp, asides) => {
    const did = await mcp.js(`await cua.screen.getState(); await cua.screen.${act}`);
    assert.equal(did.error, false, `${act}: ${did.text.slice(-200)}`);
    assert.equal(asides.length, 1);
    assert.equal(asides[0].points.length, act.startsWith("drag") ? 2 : 1);
    assert.equal(mcp.events("screen").length, 1);
  });
  // One that stays, and another app's window: nothing is done.
  await covered(false, async (mcp) => {
    assert.match((await mcp.js("await cua.screen.getState(); await cua.screen.click(2)")).text, /Something else covers that element now/);
    assert.equal(mcp.events("screen").length, 0);
  });
});

test("a window of the host's that stays where it is remains off limits, and so it does for a host that takes no such word", async () => {
  await withSmall(false, async (mcp) => {
    await mcp.js("await cua.screen.getScreenshot()");
    assert.match((await mcp.js("await cua.screen.click([500, 400])")).text, /off limits/);
    assert.equal(mcp.events("screen").length, 0);
  });
  await withSmall(true, async (mcp, { asides, pictures }) => {
    await mcp.js("await cua.screen.getScreenshot()");
    assert.match((await mcp.js("await cua.screen.click([500, 400])")).text, /off limits/);
    assert.deepEqual([asides, pictures], [[], [[]]]);
  }, { experimental: { [ACCESS_META]: { version: 1 } } });
});

// Points in two pictures can be numerically identical even though they are on different displays.
test("a drag rejects a numbered start or end that the app no longer covers", () => using({ person: () => "always" }, async (mcp) => {
  mcp.backend.configure("Notes", { isRunning: true });
  mcp.backend.screen.front = "Notes";
  const { window } = mcp.backend.snapshot("Notes");
  for (const pair of ["2,[700,500]", "[700,500],2"]) {
    mcp.backend.configure("Notes", { window });
    assert.equal((await mcp.js("await cua.screen.getState()")).error, false);
    mcp.backend.configure("Notes", { window: { ...window, screenX: 400 } });
    const result = await mcp.js("await cua.screen.drag(" + pair + ")");
    assert.match(result.text, /covers that element/);
  }
  assert.equal(mcp.events("screen").length, 0);
}));

test("if a drag destination moves to another app while waiting, neither endpoint is touched", async () => {
  let moved = false;
  await using({ reply: (params) => {
    if (params._meta[ACCESS_META].action === "drag") moved = true;
    return { action: "accept" };
  } }, async (mcp) => {
    await screenPicture(mcp);
    mcp.backend.screenAppAt = async ({ x }) => ({ id: moved && x === 120 ? "other" : "notes", displayName: "Editor" });
    const result = await mcp.js("await cua.screen.drag([100,100],[120,120])");
    assert.equal(result.error, true);
    assert.equal(mcp.events("screen").length, 0);
  });
});

test("the guide inside a call includes the same screen instructions as its first answer", () => using({}, async (mcp) => {
  const first = await mcp.js("1");
  const again = await mcp.js("nodeRepl.write(agent.documentation.get('api'))");
  assert.equal(again.error, false);
  assert.ok(again.text.includes("cua.screen"));
  assert.ok(again.text.includes("display:0"));
  assert.ok(again.text.includes(".view"));
  assert.equal(again.text, first.text);
}));

test("a runtime reset keeps a whole picture distinct from the next display", () => using({ person: () => "always" }, async (mcp) => {
  mcp.backend.screen.displays.push({ id: 2, x: -600, y: 0, width: 600, height: 500 });
  const first = await screenPicture(mcp);
  await mcp.request("tools/call", { name: "js_reset", arguments: {}, _meta: { "moss/session": "s1" } });
  const second = await screenPicture(mcp, "{display:1}");
  assert.equal((await mcp.js("await cua.screen.click([10,20])")).error, true);
  for (const { id } of [first, second]) assert.equal((await mcp.js("await cua.screen.click([10,20," + id + "])")).error, false);
  assert.deepEqual(mcp.events("screen").map((event) => event.x), [10, -590]);
}));

async function screenPicture(mcp, options = "{}", session = "s1") {
  const { result } = await mcp.request("tools/call", {
    name: "js", arguments: { code: "await cua.screen.getScreenshot(" + options + ")" }, _meta: { "moss/session": session },
  });
  const text = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  assert.equal(result.isError, false, text);
  const pictures = result.content.filter((part) => part.type === "image");
  assert.equal(pictures.length, 1);
  const size = pngSize(Buffer.from(pictures[0].data, "base64"));
  const id = Number(text.match(/Points \[x,y,(\d+)\]/)?.[1]);
  return { text, size, id };
}

test("a sharp area uses picture pixels on a secondary display, including both ends of a drag", () => using({ person: () => "session" }, async (mcp) => {
  mcp.backend.screen.displays.push({ id: 2, x: -600, y: -100, width: 600, height: 500, scale: 2 });
  const shot = await screenPicture(mcp, "{ display: 1, area: [20,10,200,100], lock: true }");
  assert.deepEqual(shot.size, { width: 400, height: 200 });
  assert.match(shot.text, /Area \[20,10,200,100\] locked on display 1/);
  const p = shot.id;
  const acted = await mcp.js("await cua.screen.getState(); await cua.screen.click([100,20," + p + "]); await cua.screen.drag([0,0," + p + "],[398,198," + p + "]); await cua.screen.move([8,2," + p + "]); await cua.screen.scroll([100,20," + p + "],'down')");
  assert.equal(acted.error, false, acted.text);
  assert.equal(acted.images, 0);
  assert.deepEqual(mcp.events("screen").map((e) => [e.x, e.y]), [[-530,-80], [-580,-90], [-576,-89], [-530,-80]]);
  assert.deepEqual([mcp.events("screen")[1].toX, mcp.events("screen")[1].toY], [-381,9]);
  const next = await screenPicture(mcp);
  assert.match(next.text, /locked on display 1/);
  assert.notEqual(next.id, p);
  for (const point of ["[100,20]", "[100,20,-999]", "[400,0," + next.id + "]"]) {
    assert.equal((await mcp.js("await cua.screen.click(" + point + ")")).error, true);
  }
  assert.equal(mcp.events("screen").length, 4);
  assert.equal((await mcp.js("await cua.screen.click([100,20," + p + "])")).error, false);
  assert.deepEqual(mcp.events("screen").slice(4).map((e) => [e.x, e.y]), [[-530, -80]]);
  assert.equal(mcp.store.cards.length, 1);
  assert.equal(mcp.store.cards[0].app, null);
}));

test("one shot, a lock, an override and reset keep their coordinates separate across sessions", () => using({ person: () => "session" }, async (mcp) => {
  const first = await screenPicture(mcp, "{area:[50,60,90,80]}");
  assert.match(first.text, /once on display 0/);
  assert.equal((await mcp.js("await cua.screen.click([1,1," + first.id + "])")).error, false);
  assert.deepEqual((await screenPicture(mcp)).size, { width: 800, height: 600 });
  const locked = await screenPicture(mcp, "{area:[10,20,60,40],lock:true}");
  const other = await screenPicture(mcp, "{}", "s2");
  assert.deepEqual(other.size, { width: 800, height: 600 });
  assert.equal((await mcp.js("await cua.screen.click([1,1," + locked.id + "])", { session: "s2" })).error, true);
  const once = await screenPicture(mcp, "{area:[30,30,40,70]}");
  assert.deepEqual(once.size, { width: 40, height: 70 });
  assert.deepEqual((await screenPicture(mcp)).size, { width: 60, height: 40 });
  const replacement = await screenPicture(mcp, "{area:[100,110,45,55],lock:true}");
  const reset = await screenPicture(mcp, "{area:null}");
  assert.match(reset.text, /Area unlocked \(reset\).*Whole display/);
  assert.equal((await mcp.js("await cua.screen.click([1,1," + replacement.id + "])")).error, false);
  assert.equal((await mcp.js("await cua.screen.click([1,1," + reset.id + "])")).error, false);
  assert.deepEqual(mcp.events("screen").map((e) => [e.x,e.y]), [[51,61], [101,111], [1,1]]);
  assert.deepEqual((await screenPicture(mcp)).size, other.size);
}));

test("a changed display or the end of screen use drops the lock and tells the next read", () => using({ person: () => "session" }, async (mcp) => {
  const lock = "{area:[0,0,50,40],lock:true}";
  const a = await screenPicture(mcp, lock);
  mcp.backend.screen.displays[0].width = 550;
  assert.match((await mcp.js("await cua.screen.click([3,5," + a.id + "])")).text, /Display changed/);
  const resized = await screenPicture(mcp);
  assert.match(resized.text, /unlocked \(display changed\)/);
  assert.equal(resized.size.width, 550);
  await screenPicture(mcp, lock);
  mcp.backend.screen.displays[0].id = 10;
  assert.match((await screenPicture(mcp)).text, /unlocked \(display changed\)/);
  await screenPicture(mcp, lock);
  await screenPicture(mcp, lock, "s2");
  mcp.send({ jsonrpc: "2.0", method: "notifications/opensky/screen-ended", params: { _meta: { "moss/session": "s1" } } });
  assert.match((await screenPicture(mcp)).text, /unlocked \(screen use ended\)/);
  assert.equal((await screenPicture(mcp, "{}", "s2")).size.width, 50);
  await mcp.request("tools/call", { name: "js_reset", arguments: {}, _meta: { "moss/session": "s2" } });
  assert.match((await screenPicture(mcp, "{}", "s2")).text, /unlocked \(runtime reset\)/);
  assert.equal(mcp.events("screen").length, 0);
}));

test("a picture the script keeps stays silent, and an invalid area never replaces a good one", () => using({ person: () => "always" }, async (mcp) => {
  await mcp.js("1");
  const kept = await mcp.js("const pic = await cua.screen.getScreenshot({area:[4,8,90,60], lock:true, emit:false})");
  assert.equal(kept.text, "");
  assert.equal(kept.images, 0);
  const shown = await mcp.js("nodeRepl.emitImage({ bytes:pic, mimeType:'image/png' }); await cua.screen.click([1,2,pic.view])");
  assert.match(shown.text, /Area \[4,8,90,60\] locked/);
  assert.equal(shown.images, 1);
  assert.deepEqual(mcp.events("screen").map((event) => [event.x, event.y]), [[5,10]]);
  for (const area of ["[]", "[0,1.5,50,40]", "[-1,0,5,5]", "[790,10,11,30]", "[4,2,0,1]", "[4,8,90,NaN]"]) {
    const bad = await mcp.js("await cua.screen.getScreenshot({area:" + area + "})");
    assert.equal(bad.error, true);
    assert.equal(bad.images, 0);
  }
  assert.equal((await screenPicture(mcp)).size.width, 90);
  assert.equal((await mcp.js("await cua.screen.getScreenshot({area:[4,8,90,60],lock:true})", { session: null })).error, true);
}));

test("a failed request on a second display leaves the first lock intact", () => using({ person: () => "always" }, async (mcp) => {
  mcp.backend.screen.displays.push({ id: 2, x: -600, y: 0, width: 600, height: 500 });
  await screenPicture(mcp, "{display:0,area:[1,2,70,80],lock:true}");
  assert.equal((await mcp.js("await cua.screen.getScreenshot({display:1,area:[500,0,200,40]})")).error, true);
  assert.match((await screenPicture(mcp)).text, /Area \[1,2,70,80\] locked on display 0/);
  const picture = mcp.backend.screenPicture;
  mcp.backend.screenPicture = async () => ({ error: "capture failed" });
  assert.equal((await mcp.js("await cua.screen.getScreenshot({display:1})")).error, true);
  mcp.backend.screenPicture = picture;
  assert.match((await screenPicture(mcp)).text, /Area \[1,2,70,80\] locked on display 0/);
}));

test("a locked area stays where it is when the app in front moves to another display", () => using({ person: () => "always" }, async (mcp) => {
  mcp.backend.screen.displays.push({ id: 2, x: 800, y: 0, width: 600, height: 500 });
  mcp.backend.configure("Notes", { isRunning: true });
  mcp.backend.screen.front = "Notes";
  await screenPicture(mcp, "{area:[1,2,70,80],lock:true}");
  mcp.backend.configure("Notes", { window: { screenX: 850, screenY: 40, width: 320, height: 200 } });
  const same = await screenPicture(mcp);
  assert.match(same.text, /Area \[1,2,70,80\] locked on display 0/);
  assert.match((await screenPicture(mcp, "{area:null}")).text, /unlocked \(reset\)/);
  assert.match((await screenPicture(mcp)).text, /Whole display 1/);
}));

test("a crop still needs the screen card and checks the actual app at the translated point", async () => {
  await using({ person: () => "refuse" }, async (mcp) => {
    const refused = await mcp.js("await cua.screen.getScreenshot({area:[20,20,60,60],lock:true})");
    assert.equal(refused.images, 0);
    assert.match(refused.text, /does not allow/);
    assert.equal(mcp.store.cards[0].app, null);
  });
  await using({ person: () => "always" }, async (mcp) => {
    mcp.backend.configure("Notes", { id: "com.waifucave.moss", isRunning: true });
    const shot = await screenPicture(mcp, "{area:[100,80,100,100]}");
    assert.match((await mcp.js("await cua.screen.click([10,10," + shot.id + "])")).text, /off limits/);
    assert.equal(mcp.events("screen").length, 0);
  });
});

test("Stop releases the current lock, even with the next picture still in flight", () => using({ person: () => "always" }, async (mcp) => {
  await screenPicture(mcp, "{area:[0,0,50,40],lock:true}");
  const capture = mcp.backend.screenPicture;
  let entered, finish;
  const started = new Promise((resolve) => { entered = resolve; });
  const held = new Promise((resolve) => { finish = resolve; });
  mcp.backend.screenPicture = async (args) => {
    entered();
    await held;
    return capture(args);
  };
  mcp.send({ jsonrpc: "2.0", id: 42000, method: "tools/call", params: {
    name: "js", _meta: { "moss/session": "s1" }, arguments: { code: "const late = await cua.screen.getScreenshot({area:[4,8,90,60], lock:true}); await cua.screen.click([2,4,late.view])" },
  } });
  await started;
  mcp.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42000 } });
  mcp.backend.screenPicture = capture;
  const next = await screenPicture(mcp);
  assert.match(next.text, /unlocked \(runtime reset\)/);
  assert.equal(next.size.width, 800);
  finish();
  assert.equal((await screenPicture(mcp)).size.width, 800);
  assert.equal(mcp.events("screen").length, 0);
}));

test("a display replaced during approval invalidates even a formerly unnumbered point", async () => {
  let display;
  await using({ reply: (params) => {
    if (params._meta[ACCESS_META].action === "click") display.id = "new";
    return { action: "accept" };
  } }, async (mcp) => {
    display = mcp.backend.screen.displays[0];
    display.id = "old";
    await screenPicture(mcp);
    assert.match((await mcp.js("await cua.screen.click([10,20])")).text, /Display changed/);
    const fresh = await screenPicture(mcp);
    assert.match(fresh.text, /Whole display 0/);
    assert.equal((await mcp.js("await cua.screen.click([10,20])")).error, true);
    assert.equal(mcp.events("screen").length, 0);
    assert.equal((await mcp.js("await cua.screen.click([10,20," + fresh.id + "])")).error, false);
  });
});

test("rounded picture dimensions map each axis separately, and switching displays ends an implicit lock", () => using({ person: () => "always" }, async (mcp) => {
  mcp.backend.screen.displays[0].scale = 2;
  mcp.backend.screen.displays.push({ id: 2, x: 800, y: 0, width: 640, height: 480 });
  const a = await screenPicture(mcp, "{area:[20,40,600,200],lock:true}");
  assert.deepEqual(a.size, { width: 800, height: 267 });
  await mcp.js("await cua.screen.move([400,133," + a.id + "])");
  const [move] = mcp.events("screen");
  assert.equal(move.x, 320);
  assert.equal(move.y, 40 + 133 * 200 / 267);
  const b = await screenPicture(mcp, "{display:1}");
  assert.match(b.text, /unlocked \(display changed\).*Whole display 1/);
  assert.deepEqual(b.size, { width: 640, height: 480 });
  assert.equal((await mcp.js("await cua.screen.click([10,20," + a.id + "])")).error, false);
  assert.equal(mcp.events("screen").at(-1).x, 27.5);
  assert.equal((await mcp.js("await cua.screen.click([10,20," + b.id + "])")).error, false);
  assert.equal(mcp.events("screen").at(-1).x, 810);
}));

test("an earlier whole picture still reaches the menu bar through two crops and a reset", () => using({ person: () => "always" }, async (mcp) => {
  const full = await screenPicture(mcp);
  assert.ok(Number.isInteger(full.id));
  const click = (id) => mcp.js("await cua.screen.click([40,8," + id + "])");
  const area = await screenPicture(mcp, "{area:[200,150,300,180],lock:true}");
  const bare = await mcp.js("await cua.screen.click([40,8])");
  assert.equal(bare.error, true);
  assert.match(bare.text, /Use \[x,y,view\]/);
  assert.ok(bare.text.includes(area.id + " area [200,150,300,180] on display 0"));
  assert.ok(bare.text.indexOf(area.id + " area") < bare.text.indexOf(full.id + " whole display 0"));
  assert.doesNotMatch(bare.text, /\n/);
  assert.equal(mcp.events("screen").length, 0);
  assert.equal((await click(full.id)).error, false);
  assert.equal((await click(area.id)).error, false);
  await screenPicture(mcp, "{area:[400,350,120,100],lock:true}");
  assert.equal((await click(full.id)).error, false);
  await screenPicture(mcp, "{area:null}");
  assert.equal((await mcp.js("await cua.screen.click([40,8])")).error, true);
  assert.equal((await click(full.id)).error, false);
  assert.equal((await click(area.id)).error, false);
  assert.deepEqual(mcp.events("screen").map((e) => [e.x, e.y]), [[40,8], [240,158], [40,8], [40,8], [240,158]]);
  mcp.backend.screen.displays[0].scale = 2;
  assert.equal((await click(full.id)).error, true);
  assert.equal((await click(area.id)).error, true);
  assert.equal(mcp.events("screen").length, 5);
}));

test("a numbered picture counts on after an end of screen use, until its display changes", () => using({ person: () => "always" }, async (mcp) => {
  const area = await screenPicture(mcp, "{area:[200,150,300,180]}");
  const click = () => mcp.js("await cua.screen.click([40,8," + area.id + "])");
  mcp.send({ jsonrpc: "2.0", method: "notifications/opensky/screen-ended", params: { _meta: { "moss/session": "s1" } } });
  const bare = await mcp.js("await cua.screen.click([40,8])");
  assert.match(bare.text, /Look at the screen first/);
  assert.equal((await click()).error, false);
  assert.deepEqual(mcp.events("screen").map((e) => [e.x, e.y]), [[240,158]]);
  mcp.backend.screen.displays[0].width += 1;
  assert.match((await click()).text, /Unknown or changed view|Display changed/);
  assert.equal(mcp.events("screen").length, 1);
}));

test("the last fifty picture maps are session-local and a changed old display leaves the current one alone", () => using({ person: () => "always" }, async (mcp) => {
  mcp.backend.screen.displays = [{id:1, x:0, y:0, width:64, height:48, main:true}, {id:2, x:-80, y:0, width:80, height:60}];
  const oldest = await screenPicture(mcp);
  const other = await screenPicture(mcp, "{display:1}");
  for (let i = 0; i < 49; i++) await screenPicture(mcp, "{display:0, area:[0,0,20,20],lock:true}");
  const current = mcp.sky.screenView("s1");
  assert.equal(current.frames.size, 50);
  assert.ok([...current.frames.values()].every((frame) => !("bytes" in frame)));
  assert.match((await mcp.js("await cua.screen.click([1,2," + oldest.id + "])")).text, /Unknown/);
  assert.equal((await mcp.js("await cua.screen.drag([3,5," + other.id + "],[8,7," + current.frame.id + "])")).error, false);
  assert.deepEqual(mcp.events("screen").map((e) => [e.x, e.y, e.toX, e.toY]), [[-77,5,8,7]]);
  mcp.backend.screen.displays[1].x = -81;
  assert.match((await mcp.js("await cua.screen.click([1,2," + other.id + "])")).text, /Display changed/);
  assert.match((await screenPicture(mcp)).text, /locked on display 0/);
  assert.equal(mcp.events("screen").length, 1);
}));

test("a call with a wrong value does nothing at all and says which one", () => using({ person: () => "session" }, async (mcp) => {
  await mcp.js("const app = await cua.getApp('Notes')");
  for (const [code, says] of [
    ["app.setValue(1, { text: 'hi' })", /value must be text, a number, or true or false/],
    ["app.typeText({ text: 'hi' }, 2)", /Pass non-empty text as a string/],
    ["app.typeText(undefined, 2)", /Pass non-empty text as a string/],
    ["cua.computer.click({ app: 'Notes', x: '60', y: '182' })", /x and y must be numbers/],
  ]) {
    const refused = await mcp.js("await " + code);
    assert.equal(refused.error, true, code);
    assert.match(refused.text, says, code);
  }
  for (const type of ["click", "type", "set_value"]) assert.equal(mcp.events(type).length, 0, type);
  assert.equal((await mcp.js("await app.setValue(1, 7)")).error, false);
  assert.equal(mcp.events("set_value")[0].value, "7");
}));

test("a key or a button asked to be held for a minute is held for the longest time there is", () => using({ person: () => "session" }, async (mcp) => {
  assert.equal((await mcp.js("const app = await cua.getApp('Notes'); await app.pressKey('a', { durationMs: 60000 }); await app.click(2, { durationMs: 60000 }); await app.click(2, { durationMs: 1500 })")).error, false);
  assert.deepEqual([mcp.events("key")[0].duration, ...mcp.events("click").map((one) => one.duration)], [10, 10, 1.5]);
  mcp.backend.screen.front = "Notes";
  assert.equal((await mcp.js("await cua.screen.getState(); await cua.screen.click(2, { durationMs: 45000 }); await cua.screen.pressKey('a', { durationMs: 45000 })")).error, false);
  assert.deepEqual(mcp.events("screen").map((one) => one.duration), [10, 10]);
}));

test("a tab whose first page doesn't come is still the session's own", () => {
  const page = { info: () => ({ url: "about:blank", title: "" }), async goto() { throw new Error("The page could not be reached."); }, async close() {} };
  return using({ person: () => "session", openBrowser: async () => ({ tabs: { new: async () => page, list: async () => [] } }) }, async (mcp) => {
    const opened = await mcp.js("const browser = await cua.browsers.get('builtin'); await browser.tabs.new('https://nowhere.example/')");
    assert.equal(opened.error, true);
    const id = /could not be reached\. The tab is open: `await cua\.getTab\("(tab-\d+)"\)`/.exec(opened.text)?.[1];
    assert.ok(id, opened.text);
    assert.match((await mcp.js("nodeRepl.write((await cua.listTabs()).map((tab) => tab.id).join())")).text, new RegExp(id + "$"));
  });
});

test("a call on a tab that names no place or no text says so, and the forms that name an element go there", () => {
  const calls = [];
  const page = { info: () => ({ url: "https://example.com/", title: "" }), async goto() {}, async close() {} };
  for (const name of ["click", "type", "press", "scroll", "wait"]) page[name] = async (...args) => { calls.push([name, ...args]); };
  return using({ person: () => "session", openBrowser: async () => ({ tabs: { new: async () => page, list: async () => [] } }) }, async (mcp) => {
    await mcp.js("const browser = await cua.browsers.get('builtin');\nconst tab = await browser.tabs.new('https://example.com/')");
    for (const [code, says] of [
      ["tab.click('#go')", /click takes \{ selector \}/], ["tab.click()", /click takes/], ["tab.click({ x: 4 })", /click takes/], ["tab.scroll('up')", /scroll takes an object/],
      ["tab.type({ selector: '#q' }, 'hi')", /text first/], ["tab.type()", /text first/], ["tab.typeText('hi', 5)", /number first/], ["tab.pressKey(5, 'Enter')", /click a field first, then press/], ["tab.wait('#done')", /wait takes/],
    ]) {
      const refused = await mcp.js("await " + code);
      assert.equal(refused.error, true, code);
      assert.match(refused.text, says, code);
      assert.match(refused.text, /Nothing was done\./, code);
    }
    assert.deepEqual(calls, []);
    const done = await mcp.js("await tab.click(3); await tab.typeText(5, 'hi'); await tab.pressKey(null, 'Enter'); await tab.wait(20); await tab.scroll({ deltaY: 50 })");
    assert.equal(done.error, false, done.text);
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [["click", { element_index: 3 }], ["click", { element_index: 5, typing: true }], ["type", "hi"], ["press", "Enter"], ["wait", { ms: 20 }], ["scroll", { deltaY: 50 }]]);
  });
});

test("a paste sent as keys leaves the app time to read it before the person's clipboard comes back; one the app took itself doesn't wait", async () => {
  const run = async (act, how) => {
    const backend = createMemoryBackend();
    backend.configure("Notes", { isRunning: true });
    backend.screen.front = "Notes";
    const steps = [];
    const { clipboardSet, pressKey, screenInput } = backend;
    backend.clipboardSet = async (data) => { steps.push(data.text); return clipboardSet(data); };
    backend.pressKey = async (args) => { steps.push("key"); await pressKey(args); return { how }; };
    backend.screenInput = async (input) => { steps.push("key"); return screenInput(input); };
    const sky = new Sky(backend, { sleep: async (ms) => { steps.push(ms); } });
    await act(sky);
    return steps;
  };
  const attached = (sky) => sky.paste({ app: "Notes", text: "hi", format: "text" });
  assert.deepEqual(await run(attached, "foreground"), ["hi", "key", 300, "original-clipboard"]);
  assert.deepEqual(await run(attached, "background"), ["hi", "key", "original-clipboard"]);
  assert.deepEqual(await run(async (sky) => sky.screen_input(await sky.screenAct("paste", { text: "hi", format: "text" })), undefined), ["hi", "key", 300, "original-clipboard"]);
});
