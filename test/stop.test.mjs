// The person presses Stop (or the host gives a call up): the call ends where it stands, and nothing more is clicked or typed.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ACCESS_META } from "../src/access.mjs";
import { stopActs } from "../src/backends/driver-client.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { BuiltinBrowser } from "../src/browser/builtin-client.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { Sky } from "../src/sky.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done, what) => {
  for (let n = 0; n < 600; n += 1) { if (done()) return; await pause(10); }
  assert.fail(`never came: ${what}`);
};

async function using({ asks = false, answer, openBrowser } = {}, run) {
  const backend = createMemoryBackend();
  const sky = new Sky(backend);
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = new Map();
  const cards = [];
  const send = (message) => input.write(encodeMessage(message));
  const parser = createFrameParser(async (message) => {
    if (message.method === "elicitation/create") {
      cards.push(message.params);
      send({ jsonrpc: "2.0", id: message.id, result: { action: await answer() } });
    } else if (message.id != null) replies.set(message.id, message);
  });
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({ input, output, sky, host: "moss", openBrowser });
  let seq = 0;
  const call = (method, params) => { const id = ++seq; send({ jsonrpc: "2.0", id, method, params }); return id; };
  const answerTo = async (id) => { await until(() => replies.has(id), `the answer to ${id}`); return replies.get(id); };
  const start = (code, session = "s1") => call("tools/call", { name: "js", arguments: { code, timeout_ms: 60_000 }, _meta: { "moss/session": session } });
  const js = async (code, session) => {
    const { result } = await answerTo(start(code, session));
    return { error: result.isError, text: result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n") };
  };
  const stop = (id) => send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "cancelled" } });
  const acts = () => backend.events.filter((event) => ["click", "type", "key", "screen", "scroll", "drag"].includes(event.type));
  await answerTo(call("initialize", { protocolVersion: "2025-06-18", capabilities: asks ? { experimental: { [ACCESS_META]: { version: 1 } } } : {}, clientInfo: { name: "test", version: "0" } }));
  try { await run({ backend, sky, sessions: attached.session, cards, replies, start, call, js, stop, acts }); } finally { attached.close(); }
}

/** Stopped, nothing more comes, no answer is sent, and the next call works. */
async function endsHere(mcp, id) {
  mcp.stop(id);
  const next = await mcp.js("const again = await cua.getApp('Notes'); nodeRepl.write('works')");
  assert.equal(next.error, false, next.text);
  assert.match(next.text, /works/);
  assert.match(next.text, /## Apps on this Mac|## Apps on this computer/, "the runtime started over, so the guide comes again");
  assert.equal(mcp.replies.has(id), false, "nobody waits for an answer to a stopped call");
}

test("a loop of clicks in one call ends with Stop", () => using({}, async (mcp) => {
  const id = mcp.start("const app = await cua.getApp('Notes'); for (;;) { await app.click(2); await new Promise((r) => setTimeout(r, 15)); }");
  await until(() => mcp.acts().length > 3, "a few clicks");
  await endsHere(mcp, id);
  const done = mcp.acts().length;
  await pause(150);
  assert.equal(mcp.acts().length, done);
}));

test("a script that stands in its own setTimeout ends with Stop, and does not click afterwards", () => using({}, async (mcp) => {
  const id = mcp.start("const app = await cua.getApp('Notes'); await app.click(2); await new Promise((r) => setTimeout(r, 400)); await app.click(2);");
  await until(() => mcp.acts().length === 1, "the first click");
  const began = Date.now();
  await endsHere(mcp, id);
  assert.ok(Date.now() - began < 5_000);
  await pause(600);
  assert.equal(mcp.acts().length, 1);
}));

test("a script that never lets go ends with Stop", () => using({}, async (mcp) => {
  const id = mcp.start("const app = await cua.getApp('Notes'); await app.click(2); while (true) {}");
  await until(() => mcp.acts().length === 1, "the click");
  await endsHere(mcp, id);
}));

test("a key that is held down is let go at once, and the keys are released after it", () => using({}, async (mcp) => {
  let letGo;
  mcp.backend.pressKey = () => new Promise((resolve) => { mcp.backend.events.push({ type: "key", down: true }); letGo = resolve; });
  mcp.backend.stopActs = async () => { mcp.backend.events.push({ type: "stop_acts" }); letGo(); };
  const id = mcp.start("const app = await cua.getApp('Notes'); await app.pressKey('w', { durationMs: 9000 }); await app.click(2);");
  await until(() => mcp.acts().length === 1, "the key");
  await endsHere(mcp, id);
  const order = mcp.backend.events.map((event) => event.type).filter((type) => ["key", "stop_acts", "release_keys", "click"].includes(type));
  assert.deepEqual(order.slice(0, 3), ["key", "stop_acts", "release_keys"]);
  assert.ok(!order.includes("click"));
}));

test("the next step of the same request is not done: a click into a field, then no text", () => using({}, async (mcp) => {
  const click = mcp.backend.click;
  let clicked;
  mcp.backend.click = async (args) => { await click(args); await new Promise((resolve) => { clicked = resolve; }); };
  const id = mcp.start("const app = await cua.getApp('Notes'); await app.typeText('hello', 1);");
  await until(() => clicked, "the click");
  mcp.stop(id);
  await pause(30);
  mcp.backend.click = click;
  clicked();
  await endsHere(mcp, id);
  assert.equal(mcp.acts().filter((event) => event.type === "type").length, 0);
}));

test("a paste that is cut off puts the clipboard back", () => using({}, async (mcp) => {
  const press = mcp.backend.pressKey;
  let pasted;
  mcp.backend.pressKey = async (args) => { await press(args); await new Promise((resolve) => { pasted = resolve; }); };
  mcp.backend.stopActs = async () => pasted();
  const id = mcp.start("const app = await cua.getApp('Notes'); await app.click(1); await app.paste('new words', { format: 'text' }); await app.click(2);");
  await until(() => pasted, "the paste");
  mcp.backend.pressKey = press;
  await endsHere(mcp, id);
  assert.equal((await mcp.backend.clipboardGet()).text, "original-clipboard");
}));

for (const target of ["cua.screen", "app"]) {
  test("Stop during " + target + ".paste preparation sends no shortcut and restores once", () => using({ asks: true, answer: async () => "accept" }, async (mcp) => {
    const set = mcp.backend.clipboardSet;
    let finish;
    mcp.backend.clipboardSet = async (data) => {
      await set(data);
      if (data.text === "draft") await new Promise((resolve) => { finish = resolve; });
    };
    let stopping = false;
    mcp.backend.stopActs = async () => { stopping = true; };
    const id = mcp.start("const app = await cua.getApp('Notes'); await " + target + ".paste('draft', {format:'text'})");
    await until(() => finish, "paste preparation");
    mcp.stop(id);
    await until(() => stopping, "Stop");
    const tracked = mcp.sessions.actingCount("s1");
    assert.equal(mcp.sessions.actingCount("s2"), 0);
    finish();
    await endsHere(mcp, id);
    assert.ok(tracked > 0, "the paste is tracked until the clipboard is back");
    assert.deepEqual(mcp.acts(), []);
    assert.deepEqual(mcp.backend.events.filter((e) => e.type === "clipboard").map((e) => e.text), ["draft", "original-clipboard"]);
  }));
}

for (const [action, block, expected] of [
  ["click(1)", "lookup", []],
  ["click(1)", "mouseMoved", ["mouseMoved"]],
  ["click(1)", "mousePressed", ["mouseMoved", "mousePressed", "mouseReleased"]],
  ["press('shift+a')", "keyDown", ["keyDown Shift", "keyUp Shift"]],
]) {
  test("Stop in a browser " + action + " during " + block + " allows only releases", async () => {
    let resume;
    const sent = [];
    const browser = new BuiltinBrowser({
      onRelease() {},
      async request(method, args) {
        if (method === "create") return { tab: 1 };
        const type = method === "eval" ? "lookup" : args.params.type;
        if (method === "cdp") sent.push(type + (args.params.key ? " " + args.params.key : ""));
        if (type === block && !resume) await new Promise((resolve) => { resume = resolve; });
        if (method === "eval") return { value: [{ index: 1, name: "Run", depth: 0, bounds: { x: 0, y: 0, width: 10, height: 10 }, at: { x: 5, y: 5 } }] };
        return {};
      },
    });
    await using({ openBrowser: async () => browser }, async (mcp) => {
      // Only stall the action's lookup, after the automatic snapshot on open.
      resume = () => {};
      assert.equal((await mcp.js("const tab = await (await cua.browsers.get('builtin')).tabs.new()")).error, false);
      resume = null;
      const id = mcp.start("await tab." + action);
      await until(() => resume, block);
      await endsHere(mcp, id);
      resume();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(sent, expected);
    });
  });
}

test("a stopped app lookup never asks for a card after the next call begins", () => using({ asks: true, answer: async () => "accept" }, async (mcp) => {
  const identify = mcp.backend.identifyApp;
  let finish;
  mcp.backend.identifyApp = async (name) => {
    const app = await identify(name);
    await new Promise((resolve) => { finish = resolve; });
    return app;
  };
  const id = mcp.start("await cua.getApp('Notes')");
  await until(() => finish, "identifying the app");
  mcp.stop(id);
  assert.equal((await mcp.js("nodeRepl.write(7)", "s2")).error, false);
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(mcp.cards.map((card) => card._meta[ACCESS_META].session), []);
}));

test("a card answered after Stop does nothing", () => {
  let allow;
  return using({ asks: true, answer: () => new Promise((resolve) => { allow = () => resolve("accept"); }) }, async (mcp) => {
    const id = mcp.start("const app = await cua.getApp('Notes'); await app.click(2);");
    await until(() => allow, "the card");
    mcp.stop(id);
    const after = mcp.js("nodeRepl.write('works')");
    assert.match((await after).text, /works/);
    allow();
    await pause(100);
    assert.equal(mcp.backend.events.some((event) => event.type === "launch"), false, "the app isn't opened either");
    assert.equal(mcp.acts().length, 0);
  });
});

test("a call that waits in line is dropped by its own Stop, and the one that runs goes on", () => using({}, async (mcp) => {
  const first = mcp.start("const app = await cua.getApp('Notes'); await new Promise((r) => setTimeout(r, 150)); await app.click(2); nodeRepl.write('first')", "s1");
  const second = mcp.start("const other = await cua.getApp('Notes'); await other.typeText('second')", "s2");
  mcp.stop(second);
  await until(() => mcp.replies.has(first), "the first call's answer");
  assert.equal(mcp.replies.get(first).result.isError, false);
  assert.match((await mcp.js("nodeRepl.write('third')")).text, /third/);
  assert.deepEqual(mcp.acts().map((event) => event.type), ["click"]);
  assert.equal(mcp.replies.has(second), false);
}));

test("a call keeps its own session while another session's call comes in", () => using({ asks: true, answer: async () => "accept" }, async (mcp) => {
  const first = mcp.start("await new Promise((r) => setTimeout(r, 100)); await cua.getApp('Notes')", "s1");
  await pause(20);
  const second = mcp.start("nodeRepl.write('hi')", "s2");
  await until(() => mcp.replies.has(first) && mcp.replies.has(second), "both");
  assert.deepEqual(mcp.cards.map((card) => card._meta[ACCESS_META].session), ["s1"]);
}));

test("a cancelled reset waiting behind work does not erase the running session's names", () => using({}, async (mcp) => {
  const first = mcp.start("const draft = 17; await new Promise((r) => setTimeout(r, 100))");
  const reset = mcp.call("tools/call", { name: "js_reset", arguments: {}, _meta: { "moss/session": "s2" } });
  mcp.stop(reset);
  const next = await mcp.js("nodeRepl.write(draft)");
  assert.equal(mcp.replies.get(first).result.isError, false);
  assert.equal(mcp.replies.has(reset), false);
  assert.equal(next.text, "17");
}));

test("Stop for a call that is over, or that there never was, changes nothing", () => using({}, async (mcp) => {
  const id = mcp.start("let kept = 7");
  await until(() => mcp.replies.has(id), "the answer");
  mcp.stop(id);
  mcp.stop(999);
  assert.match((await mcp.js("nodeRepl.write(kept)")).text, /7/);
}));

test("a driver is told which of its requests are stopped acts, and nothing when there are none", async () => {
  const sent = [];
  const client = { waiting: () => new Map([[4, { cmd: "tree" }], [5, { cmd: "press_key" }], [6, { cmd: "screen_input" }]]), request: async (cmd, params) => { sent.push([cmd, params]); } };
  await stopActs(client);
  assert.deepEqual(sent, [["stop_act", { acts: [5, 6] }]]);
  await stopActs({ ...client, waiting: () => new Map([[7, { cmd: "tree" }]]) });
  assert.equal(sent.length, 1);
});

test("a cancelled reset behind its own session leaves both sessions' kept names in place", () => using({}, async (mcp) => {
  const list = mcp.backend.listApps;
  let resume;
  mcp.backend.listApps = async () => {
    await new Promise((resolve) => { resume = resolve; });
    return list();
  };
  const first = mcp.start("const draft = 17; await cua.listApps()", "s1");
  await until(() => resume, "the running call");
  const reset = mcp.call("tools/call", { name: "js_reset", arguments: {}, _meta: { "moss/session": "s1" } });
  mcp.stop(reset);
  assert.equal((await mcp.js("const draft = 28", "s2")).error, false);
  resume();
  assert.equal((await mcp.js("nodeRepl.write(draft)", "s1")).text, "17");
  assert.equal((await mcp.js("nodeRepl.write(draft)", "s2")).text, "28");
  assert.equal(mcp.replies.get(first).result.isError, false);
  assert.equal(mcp.replies.has(reset), false);
}));

test("a reset cancelled during end-of-call cleanup does not erase the worker's names", () => using({}, async (mcp) => {
  assert.equal((await mcp.js("const draft = 17", null)).error, false);
  let resume;
  const release = mcp.backend.releaseKeys;
  mcp.backend.releaseKeys = () => new Promise((resolve) => { resume = resolve; });
  const reset = mcp.call("tools/call", { name: "js_reset", arguments: {} });
  await until(() => resume, "reset cleanup");
  mcp.stop(reset);
  mcp.backend.releaseKeys = release;
  resume();
  assert.equal((await mcp.js("nodeRepl.write(draft)", null)).text, "17");
  assert.equal(mcp.replies.has(reset), false);
}));
