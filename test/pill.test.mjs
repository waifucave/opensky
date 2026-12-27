// The pill that says who is using this computer: whom it names, how long, and the person's press on its Stop.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ACCESS_META } from "../src/access.mjs";
import { DriverClient, SocketClient, pillOf } from "../src/backends/driver-client.mjs";
import { createDesktopBackend } from "../src/backends/desktop.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { SkyError } from "../src/errors.mjs";
import { HELD_SECONDS, KEYS_SECONDS, PILL_SECONDS, cardOf, createPill, whoOf } from "../src/pill.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { Sky } from "../src/sky.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done, what) => {
  for (let n = 0; n < 600; n += 1) { if (done()) return; await pause(10); }
  assert.fail(`never came: ${what}`);
};
const MAPLE = { name: "Maple", color: "#D15F0C" };

async function using(run, takes = { stopped: true }) {
  const backend = createMemoryBackend();
  const input = new PassThrough(), output = new PassThrough();
  const replies = new Map(), notices = [];
  const send = (message) => input.write(encodeMessage(message));
  const parser = createFrameParser(async (message) => {
    if (message.method === "elicitation/create") send({ jsonrpc: "2.0", id: message.id, result: { action: "accept", _meta: { persist: "session" } } });
    else if (message.id != null) replies.set(message.id, message);
    else notices.push(message);
  });
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({ input, output, sky: new Sky(backend), host: "moss" });
  let seq = 0;
  const call = (method, params) => { const id = ++seq; send({ jsonrpc: "2.0", id, method, params }); return id; };
  // (No name to say: a host with the one session.)
  const start = (code, session = "s1", who = MAPLE) => call("tools/call", { name: "js", arguments: { code, timeout_ms: 60_000 }, _meta: who ? { "moss/session": session, "opensky/who": who } : {} });
  const answer = async (id) => {
    await until(() => replies.has(id), `the answer to ${id}`);
    const { result } = replies.get(id);
    return { error: result.isError, text: result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n") };
  };
  const js = (...args) => answer(start(...args));
  const reset = () => answer(call("tools/call", { name: "js_reset", arguments: {}, _meta: {} }));
  const of = (type) => backend.events.filter((event) => event.type === type);
  const tell = (method, params) => send({ jsonrpc: "2.0", method, params });
  await until(() => true);
  call("initialize", { protocolVersion: "2025-06-18", capabilities: { experimental: { [ACCESS_META]: { version: 1, ...takes } } }, clientInfo: { name: "test", version: "0" } });
  await until(() => replies.has(1), "the greeting");
  try { await run({ backend, start, answer, js, reset, of, tell, notices }); } finally { attached.close(); }
}
const shown = (mcp) => mcp.of("pill").map(({ state }) => state.name ?? null);
/** Every change has a higher number than all before it. */
const rises = (mcp) => { const numbers = mcp.of("pill").map(({ state }) => state.number); assert.deepEqual(numbers, [...new Set(numbers)].sort((a, b) => a - b)); };
const LOOP = "await cua.screen.getScreenshot(); for (;;) { await cua.screen.click([500, 400]); await new Promise((r) => setTimeout(r, 15)); }";

test("the pill names who uses the screen, in their colour, from the first look on", () => using(async (mcp) => {
  await mcp.js("await cua.getApp('Notes')");
  assert.deepEqual(shown(mcp), [], "an app in the background takes nothing");
  const did = await mcp.js("await cua.screen.getScreenshot(); await cua.screen.click([500, 400])");
  assert.equal(did.error, false, did.text.slice(-300));
  // A call that holds the screen, and its end: from there on the name stays for a while. What stays the same isn't said twice.
  assert.deepEqual(shown(mcp), ["Maple", "Maple"]);
  rises(mcp);
  const [{ state }, last] = mcp.of("pill");
  assert.equal(last.state.owner, state.owner);
  assert.equal(mcp.of("screen")[0].owner, state.owner, "the act says whose it is");
  assert.equal(state.color, "#D15F0C");
  assert.equal(state.seconds, HELD_SECONDS);
  assert.ok(last.state.seconds > PILL_SECONDS - 1 && last.state.seconds <= PILL_SECONDS);
  assert.equal(state.display, mcp.backend.screen.displays[0].id);
}));

test("two after one another: it says who uses it now, and goes when that one is done", () => using(async (mcp) => {
  await mcp.js("await cua.screen.getScreenshot()");
  await mcp.js("await cua.screen.getScreenshot()", "s2", { name: "Fig", color: "#2E906A" });
  mcp.tell("notifications/opensky/screen-ended", { _meta: { "moss/session": "s2" } });
  mcp.tell("notifications/opensky/screen-ended", { _meta: { "moss/session": "s1" } });
  await until(() => shown(mcp).length === 5, "the end");
  await pause(20);
  assert.deepEqual(shown(mcp), ["Maple", "Maple", "Fig", "Fig", null]);
  rises(mcp);
}));

test("without a name it is OpenSky, and what isn't a name or a colour is left out", () => {
  assert.deepEqual(whoOf(undefined), { name: "OpenSky" });
  assert.deepEqual(whoOf({ "opensky/who": { name: "  A\n b ", color: "blue", darkColor: "#FAFAFA" } }), { name: "A b", darkColor: "#FAFAFA" });
});

test("the person's Stop ends the running call at once, the agent reads why, and the host hears whose it was", () => using(async (mcp) => {
  const id = mcp.start(LOOP);
  await until(() => mcp.of("screen").length > 3, "a few clicks");
  mcp.backend.pressStop();
  const said = await mcp.answer(id);
  assert.equal(said.error, true);
  assert.match(said.text, /The person pressed Stop on the screen/);
  const done = mcp.of("screen").length;
  assert.deepEqual(mcp.notices.filter((one) => one.method === "notifications/opensky/screen-stopped").map((one) => one.params), [{ _meta: { [ACCESS_META]: { version: 1, kind: "stopped", session: "s1" } } }]);
  await until(() => shown(mcp).at(-1) === null, "nobody");
  // The host has said nothing yet: nothing more is clicked all the same, in an app of its own either; another session isn't held up.
  assert.match((await mcp.js("await cua.screen.click([500, 400])")).text, /pressed Stop/);
  assert.match((await mcp.js("const app = await cua.getApp('Notes'); await app.click(2)")).text, /pressed Stop/);
  assert.equal(mcp.of("screen").length, done);
  assert.equal((await mcp.js("nodeRepl.write('works')", "s2")).text.includes("works"), true);
  // Once the host says that the turn is over, the session may be asked for something new.
  mcp.tell("notifications/opensky/screen-ended", { _meta: { "moss/session": "s1" } });
  assert.equal((await mcp.js("await cua.screen.getScreenshot()")).error, false);
}));

test("a step the script didn't wait for is still the call's: the Stop ends it, and the agent reads why", () => using(async (mcp) => {
  let letGo;
  mcp.backend.pressKey = () => new Promise((resolve) => { mcp.backend.events.push({ type: "key" }); letGo = resolve; });
  mcp.backend.stopActs = async () => { mcp.backend.events.push({ type: "stop_acts" }); letGo(); };
  const id = mcp.start("const app = await cua.getApp('Notes'); await cua.screen.getScreenshot(); void app.pressKey('w', { durationMs: 9000 }); await new Promise((r) => setTimeout(r, 300)); nodeRepl.write('the script is over');");
  await until(() => mcp.of("key").length === 1, "the key");
  await pause(600);
  mcp.backend.pressStop();
  assert.match((await mcp.answer(id)).text, /The person pressed Stop on the screen/);
  assert.equal(mcp.of("stop_acts").length, 1);
}));

test("the Stop ends the call of the one who has the screen, and no other's", () => using(async (mcp) => {
  const other = mcp.start("const app = await cua.getApp('Notes'); let n = 0; while (n < 40) { await app.click(2); n += 1; await new Promise((r) => setTimeout(r, 15)); } nodeRepl.write('all ' + n);", "s2", { name: "Fig", color: "#2E906A" });
  const holder = mcp.start(LOOP);
  await until(() => mcp.of("screen").length > 2 && mcp.of("click").length > 2, "both at work");
  mcp.backend.pressStop();
  assert.match((await mcp.answer(holder)).text, /pressed Stop/);
  const said = await mcp.answer(other);
  assert.equal(said.error, false, said.text);
  assert.match(said.text, /all 40/);
}));

test("a press after the use was over stops nobody", () => using(async (mcp) => {
  await mcp.js("await cua.screen.getScreenshot()");
  mcp.tell("notifications/opensky/screen-ended", { _meta: { "moss/session": "s1" } });
  await until(() => shown(mcp).at(-1) === null, "the end");
  mcp.backend.pressStop(mcp.of("pill")[0].state.owner);
  assert.equal((await mcp.js("await cua.screen.getScreenshot()")).error, false);
  assert.equal(mcp.notices.length, 0);
}));

test("the host's card at the top is told on, also with the next pill", () => using(async (mcp) => {
  await mcp.js("await cua.screen.getScreenshot()");
  mcp.tell("notifications/opensky/screen-card", { card: { x: 556, y: 0, width: 400, height: 180 } });
  await until(() => mcp.of("pill_card").length === 1, "the card");
  await mcp.js("await cua.screen.getScreenshot()");
  assert.deepEqual(mcp.of("pill").at(-1).state.card, { x: 556, y: 0, width: 400, height: 180 });
  mcp.tell("notifications/opensky/screen-card", { card: null });
  await until(() => mcp.of("pill_card").length === 2, "the card closed");
  assert.equal(mcp.of("pill_card").at(-1).card, null);
  assert.equal(cardOf({ card: { x: 1 } }), null);
}));

test("a picture that has the sign in it says where it stands, and how to see what is under it", () => using(async (mcp) => {
  assert.doesNotMatch((await mcp.js("await cua.screen.getScreenshot()")).text, /Your own sign/);
  const take = mcp.backend.screenPicture;
  mcp.backend.screenPicture = async (args) => ({ ...await take(args), sign: [260, 8, 280, 36] });
  assert.match((await mcp.js("await cua.screen.getScreenshot()")).text, /Your own sign covers \[260,8,280,36\]/);
}));

test("only a host that takes the word of a press gets the sign: for any other nothing is drawn, said or stopped", async () => {
  await using(async (mcp) => {
    assert.equal((await mcp.js("await cua.screen.getScreenshot(); await cua.screen.click([500, 400])")).error, false);
    mcp.backend.pressStop(1);
    assert.equal((await mcp.js("await cua.screen.getScreenshot()")).error, false);
    assert.deepEqual([mcp.of("pill"), mcp.notices, mcp.of("screen")[0].owner], [[], [], undefined]);
  }, {});
  // The original host: neither, whatever it can ask the person.
  const backend = createMemoryBackend(), input = new PassThrough(), output = new PassThrough(), replies = new Map();
  const send = (message) => input.write(encodeMessage(message));
  const parser = createFrameParser(async (message) => {
    if (message.method === "elicitation/create") send({ jsonrpc: "2.0", id: message.id, result: { action: "accept" } });
    else replies.set(message.id, message);
  });
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({ input, output, sky: new Sky(backend) });
  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { elicitation: {}, experimental: { [ACCESS_META]: { version: 1, stopped: true } } }, clientInfo: { name: "test", version: "0" } } });
    await until(() => replies.has(1), "the greeting");
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "js", arguments: { title: "t", code: "await cua.screen.getScreenshot(); await cua.screen.click([500, 400]); nodeRepl.write('done')" } } });
    await until(() => replies.has(2), "the answer");
    assert.match(JSON.stringify(replies.get(2).result.content), /done/);
    assert.deepEqual(backend.events.filter((event) => event.type === "pill"), []);
  } finally { attached.close(); }
});

test("one owner at a time: its time runs, it goes by itself, and a press on its sign then stops nobody", async () => {
  let time = 1000;
  const drawn = [];
  const pill = createPill({ pill: async (state) => { drawn.push([state.name ?? null, state.seconds ?? 0]); return { applied: true }; } }, { now: () => time });
  const maple = { session: "s1", meta: { "opensky/who": MAPLE } }, unnamed = { session: null, meta: {} };
  const first = await pill.claim(unnamed, 1);
  assert.deepEqual(pill.pressed(first), { session: null });
  assert.equal(pill.pressed(first), undefined, "once");
  const second = await pill.claim(maple, 1);
  assert.ok(second > first);
  time += PILL_SECONDS * 2000;
  assert.equal(await pill.claim(maple, 1), second, "a call that goes on keeps it");
  pill.letGo(maple);
  pill.ended("s1");
  assert.equal(pill.pressed(second), undefined);
  assert.deepEqual(drawn, [["OpenSky", HELD_SECONDS], [null, 0], ["Maple", HELD_SECONDS], ["Maple", PILL_SECONDS], [null, 0]]);
});

test("a reading that comes back late claims nothing: neither from another session nor after its call", () => using(async (mcp) => {
  mcp.backend.configure("Notes", { isRunning: true });
  mcp.backend.screen.front = "Notes";
  const read = mcp.backend.tree;
  let come;
  mcp.backend.tree = (...args) => new Promise((resolve) => { come = () => resolve(read(...args)); });
  // The call returns without waiting for it.
  assert.equal((await mcp.js("await cua.screen.getScreenshot(); void cua.screen.getState().catch(() => {}); await new Promise((r) => setTimeout(r, 200)); nodeRepl.write('returned')")).text.includes("returned"), true);
  mcp.backend.tree = read;
  await mcp.js("await cua.screen.getScreenshot()", "s2", { name: "Fig", color: "#2E906A" });
  const before = shown(mcp).length;
  come();
  await pause(100);
  assert.equal(shown(mcp).length, before);
  assert.equal(shown(mcp).at(-1), "Fig");
  mcp.backend.pressStop();
  await until(() => mcp.notices.length === 1, "the word");
  assert.equal(mcp.notices[0].params._meta[ACCESS_META].session, "s2");
}));

test("a press on the sign of the one before stops that one, not who has the screen since", () => using(async (mcp) => {
  await mcp.js("await cua.screen.getScreenshot()");
  const old = mcp.of("pill").at(-1).state.owner;
  const id = mcp.start("await cua.screen.getScreenshot(); await new Promise((r) => setTimeout(r, 400)); await cua.screen.click([500, 400]); nodeRepl.write('went on')", "s2", { name: "Fig", color: "#2E906A" });
  await until(() => shown(mcp).at(-1) === "Fig", "the other one");
  mcp.backend.pressStop(old);
  assert.match((await mcp.answer(id)).text, /went on/);
  assert.deepEqual(mcp.notices.map((one) => one.params._meta[ACCESS_META].session), ["s1"]);
}));

test("three clicks at once claim once, and after the Stop the last thing the driver hears is that nobody has it", () => using(async (mcp) => {
  const input = mcp.backend.screenInput;
  let go;
  mcp.backend.screenInput = (act) => (go ? input(act) : new Promise((resolve) => { go = () => resolve(); }));
  const id = mcp.start("await cua.screen.getScreenshot(); await Promise.all([1, 2, 3].map(() => cua.screen.click([500, 400])));");
  await until(() => go, "the first click");
  await pause(50);
  mcp.backend.pressStop();
  go();
  assert.match((await mcp.answer(id)).text, /pressed Stop/);
  await pause(50);
  assert.deepEqual(shown(mcp), ["Maple", null]);
  mcp.tell("notifications/opensky/screen-ended", { _meta: { "moss/session": "s1" } });
  await pause(50);
  assert.deepEqual(shown(mcp), ["Maple", null]);
  rises(mcp);
}));

test("that nobody has the screen is said again until the driver answers", async () => {
  const heard = [];
  const pill = createPill({ pill: async (state) => { heard.push(state.name ?? null); if (!state.name && heard.length < 3) throw new Error("no answer"); return { applied: true }; } });
  await pill.claim({ session: "s1", meta: { "opensky/who": MAPLE } }, 1);
  pill.ended("s1");
  await until(() => heard.length === 3, "a second time");
  assert.deepEqual(heard, ["Maple", null, null]);
});

test("a driver that went takes its sign along: a later one isn't told of it, and is not started for that", async () => {
  // Ends at an act; else it answers, and says what it was sent on its error output.
  const script = `process.stdin.on("data", (d) => { for (const line of String(d).trim().split("\\n")) { const m = JSON.parse(line); process.stderr.write(line + "\\n"); if (m.cmd === "screen_input") process.exit(1); process.stdout.write(JSON.stringify({ id: m.id, ok: true, result: { applied: true } }) + "\\n"); } });`;
  const client = new DriverClient(process.execPath, ["-e", script]);
  const backend = pillOf(client);
  const pill = createPill(backend);
  backend.onDriverLost(() => pill.lost());
  const call = { session: "s1", meta: { "opensky/who": MAPLE } };
  await pill.claim(call, 1);
  await assert.rejects(client.request("screen_input", {}), (error) => error.code === "driver_exited");
  pill.letGo(call);
  await pause(50);
  assert.equal(client.connected, false, "nothing was started to hear that nobody has it");
  client.stderr = "";
  await client.request("release_keys");
  assert.doesNotMatch(client.stderr, /"pill"/);
  await client.close();
});

// A driver that ends at its first word about a sign, or at the first request after it; each start begins with that word again. It says what it was sent.
const goneAt = (when, applied = true) => `let n = 0; process.stdin.on("data", (d) => { for (const line of String(d).trim().split("\\n")) { const m = JSON.parse(line); process.stderr.write(line + "\\n"); if (m.cmd === ${JSON.stringify(when)}) process.exit(1); process.stdout.write(JSON.stringify({ id: m.id, ok: true, result: { applied: ${applied} } }) + "\\n"); } });`;
async function driven(script, run) {
  const client = new DriverClient(process.execPath, ["-e", script]);
  const heard = [];
  const start = client.start.bind(client);
  client.start = () => { const fresh = !client.child; start(); if (fresh) client.child.stderr.on("data", (d) => heard.push(...String(d).trim().split("\n").map((line) => JSON.parse(line).cmd))); };
  const backend = pillOf(client), pill = createPill(backend);
  backend.onDriverLost(() => pill.lost());
  try { await run({ client, pill, heard, call: { session: "s1", meta: { "opensky/who": MAPLE } } }); } finally { await client.close(); }
}
const noSign = (error) => error.code === "sign_lost" && /Nothing was done/.test(error.message);

test("a driver that goes while it draws the sign: the claim fails, and a later driver gets no input for it", () => driven(goneAt("pill"), async ({ client, pill, heard, call }) => {
  await assert.rejects(pill.claim(call, 1), noSign);
  await assert.rejects(client.request("screen_input", { owner: 1 }), noSign);
  await client.request("release_keys");
  assert.deepEqual(heard, ["pill", "release_keys"]);
}));

test("a driver that goes after the sign was there: the act is refused, and the next claim is shown by the new driver before its input", () => driven(goneAt("quit"), async ({ client, pill, heard, call }) => {
  const owner = await pill.claim(call, 1);
  await assert.rejects(client.request("quit"));
  await assert.rejects(client.request("screen_input", { owner }), noSign);
  await assert.rejects(client.request("press_key", { keys: owner }), noSign);
  const later = await pill.claim(call, 1);
  assert.notEqual(later, owner);
  await client.request("screen_input", { owner: later });
  assert.deepEqual(heard, ["pill", "quit", "pill", "screen_input"]);
}));

test("a sign the driver did not take up is none: nothing is sent for it", () => driven(goneAt("quit", false), async ({ client, pill, heard, call }) => {
  await assert.rejects(pill.claim(call, 1), noSign);
  await assert.rejects(client.request("screen_input", { owner: 1 }), noSign);
  assert.deepEqual(heard, ["pill"]);
}));

test("a failed claim is cleared at cleanup and never redrawn as a timed sign", () => using(async (mcp) => {
  const updates = [];
  mcp.backend.pill = async (state) => {
    updates.push(state.owner);
    return { applied: updates.length > 1 };
  };
  assert.match((await mcp.js("await cua.screen.pressKey('w')")).text, /couldn't be shown/);
  assert.equal(mcp.of("screen").length, 0);
  assert.ok(updates[0]);
  assert.deepEqual(updates.slice(1), [undefined]);
}));

test("losing just the drawing child requires a new confirmed owner before the next key", async () => {
  const script = 'process.stdin.on("data", (d) => { for (const line of String(d).trim().split("\\n")) { const m = JSON.parse(line); if (m.cmd === "lost") console.log(JSON.stringify({ event: "sign_lost", owner: m.owner })); console.log(JSON.stringify({ id: m.id, ok: true, result: { applied: true } })); } });';
  await driven(script, async ({ client, pill, call }) => {
    const owner = await pill.claim(call, 1);
    await client.request("lost", { owner });
    assert.ok(client.connected);
    await assert.rejects(client.request("screen_input", { owner }), noSign);
    await assert.rejects(client.request("press_key", { keys: owner }), noSign);
    const next = await pill.claim(call, 1);
    assert.ok(next > owner);
    await client.request("screen_input", { owner: next });
  });
});

test("over a socket the same: input goes to the helper that has the sign", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "os-")), socketPath = path.join(dir, "s");
  const heard = [];
  let last;
  const server = net.createServer((socket) => {
    last = socket;
    socket.on("error", () => {});
    socket.on("data", (d) => { for (const line of String(d).trim().split("\n")) { const m = JSON.parse(line); heard.push(m.cmd); socket.write(`${JSON.stringify({ id: m.id, ok: true, result: { applied: true } })}\n`); } });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const client = new SocketClient({ socketPath });
  const backend = pillOf(client), pill = createPill(backend);
  let lost = 0;
  backend.onDriverLost(() => { lost += 1; pill.lost(); });
  const call = { session: "s1", meta: { "opensky/who": MAPLE } };
  try {
    const owner = await pill.claim(call, 1);
    await client.request("screen_input", { owner });
    last.destroy();
    await until(() => lost === 1, "the loss");
    await assert.rejects(client.request("screen_input", { owner }), noSign);
    // The new connection begins with nobody, before anything else goes over it.
    assert.deepEqual(heard, ["pill", "screen_input", "pill"]);
  } finally {
    await client.close();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a helper connection that goes while the sign is drawn: it is never shown again by itself, and the next connection says nobody first", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "os-")), socketPath = path.join(dir, "s");
  const heard = [];
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (d) => { for (const line of String(d).trim().split("\n")) {
      const m = JSON.parse(line);
      heard.push([m.cmd, m.owner ?? null, m.number]);
      if (m.owner && heard.length === 1) { socket.destroy(); return; }
      socket.write(`${JSON.stringify({ id: m.id, ok: true, result: { applied: true } })}\n`);
    } });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const client = new SocketClient({ socketPath });
  const backend = pillOf(client), pill = createPill(backend);
  backend.onDriverLost(() => pill.lost());
  const call = { session: "s1", meta: { "opensky/who": MAPLE } };
  try {
    await assert.rejects(pill.claim(call, 1), noSign);
    await client.request("release_keys");
    assert.deepEqual(heard.map(([cmd, owner]) => [cmd, owner !== null]), [["pill", true], ["pill", false], ["release_keys", false]]);
    // The next claim is newer than that word.
    await pill.claim(call, 1);
    assert.ok(heard[3][2] > heard[1][2] && heard[1][2] > heard[0][2], JSON.stringify(heard));
  } finally {
    await client.close();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Stop in the middle of an edit: the caller reads what the field was left with", () => using(async (mcp) => {
  let halt;
  mcp.backend.typeText = () => new Promise((_, reject) => { halt = () => reject(new SkyError("stopped", 'The call was stopped. The field holds "" now.', { holds: "" })); });
  mcp.backend.stopActs = async () => halt();
  const id = mcp.start("const app = await cua.getApp('Notes'); await cua.screen.getScreenshot(); await app.typeText('new');");
  await until(() => halt, "the text");
  mcp.backend.pressStop();
  assert.match((await mcp.answer(id)).text, /pressed Stop.*The field holds "" now/s);
}));

test("a failed restoration reported as the call stops still reaches the agent", () => using(async (mcp) => {
  let end;
  mcp.backend.pressKey = () => new Promise((_, reject) => {
    end = () => reject(new SkyError("not_editable", 'The app didn’t take the text. The field holds "" now.', { holds: "" }));
  });
  mcp.backend.stopActs = async () => end();
  const id = mcp.start("const app = await cua.getApp('Notes'); await cua.screen.getScreenshot(); await app.paste('new', {format:'text'})");
  await until(() => end, "the paste");
  mcp.backend.pressStop();
  assert.match((await mcp.answer(id)).text, /pressed Stop.*The field holds "" now/s);
}));

test("two acts of one call at once: neither has the claim before the sign is there", async () => {
  let drawn;
  const pill = createPill({ pill: () => new Promise((resolve) => { drawn = () => resolve({ applied: true }); }) });
  const call = { session: "s1", meta: { "opensky/who": MAPLE } }, claimed = [];
  const both = Promise.all([pill.claim(call, 1), pill.claim(call, 1)].map((one) => one.then((owner) => claimed.push(owner))));
  await pause(30);
  assert.deepEqual(claimed, []);
  drawn();
  await both;
  assert.equal(claimed.length, 2);
  assert.equal(claimed[0], claimed[1]);
});

test("every input of a paste is its owner's, so the driver's own Stop ends it too", () => using(async (mcp) => {
  await mcp.js("await cua.screen.getScreenshot(); await cua.screen.paste('hello', { format: 'text' }); await cua.screen.pressKey('ctrl+v');");
  const { owner } = mcp.of("pill")[0].state;
  assert.deepEqual(mcp.of("screen").map((one) => [one.kind, one.owner]), [["pressKey", owner], ["pressKey", owner]]);
}));

test("a look that was still waiting when the host ended the use of the screen names nobody", () => using(async (mcp) => {
  const read = mcp.backend.tree;
  let go;
  mcp.backend.screen.front = "Notes";
  mcp.backend.tree = async (...args) => { await new Promise((resolve) => { go = resolve; }); return read.apply(mcp.backend, args); };
  await mcp.js("await cua.screen.getScreenshot()");
  const id = mcp.start("let said = 'none'; try { await cua.screen.getState(); } catch (error) { said = error.message; } nodeRepl.write(said);");
  await until(() => go, "the read");
  mcp.tell("notifications/opensky/screen-ended", { _meta: { "moss/session": "s1" } });
  await until(() => shown(mcp).at(-1) === null, "the end");
  const before = shown(mcp).length;
  go();
  assert.match((await mcp.answer(id)).text, /was ended meanwhile/);
  await pause(50);
  assert.deepEqual(shown(mcp).slice(before), []);
}));

test("a field that makes something else of the text took it: it is typed once, claims nothing, and the caller reads what it holds", () => using(async (mcp) => {
  const asked = [];
  mcp.backend.typeText = async ({ keys }) => { asked.push(keys); return { how: "background", holds: "A" }; };
  assert.match((await mcp.js("const app = await cua.getApp('Notes'); await app.typeText('a');")).text, /The field holds "A" now/);
  assert.deepEqual(asked, ["ask"]);
  assert.deepEqual(mcp.of("pill"), []);
}));

test("only the displayed session's attached edits carry its Stop, without taking the keyboard", () => using(async (mcp) => {
  const sent = [];
  const desktop = createDesktopBackend({ combo: (key) => key, client: { async request(cmd, args) {
    sent.push([cmd, args.keys, args.editOwner]);
    return { how: "background" };
  } } });
  for (const key of ["typeText", "pressKey", "setValue"]) mcp.backend[key] = desktop[key];
  const first = await mcp.js("const a = await cua.getApp('Notes'); await cua.screen.getScreenshot(); await a.typeText('new')");
  assert.equal(first.error, false, first.text);
  const owner = mcp.of("pill")[0].state.owner;
  assert.ok(owner);
  assert.equal((await mcp.js("await a.paste('new', {format:'text'}); await a.setValue(1, 'value')")).error, false);
  const other = await mcp.js("const b = await cua.getApp('Notes'); await b.typeText('other')", "s2");
  assert.equal(other.error, false, other.text);
  assert.deepEqual(sent, [["type_text", "ask", owner], ["press_key", "ask", owner], ["set_value", "ask", owner], ["type_text", "ask", undefined]]);
  assert.deepEqual(shown(mcp), ["Maple", "Maple"]);
}));

test("text for an attached app that needs the person's keyboard: the screen is that session's for as long as it lasts, under its own name", () => using(async (mcp) => {
  let forward;
  mcp.backend.typeText = async ({ text, keys }) => {
    if (keys === "ask") throw new SkyError("needs_screen", "It has to come forward.", { display: 7 });
    mcp.backend.events.push({ type: "typed", text, keys });
    await new Promise((resolve) => { forward = resolve; });
  };
  const id = mcp.start("const app = await cua.getApp('Notes'); await app.typeText('hello'); await new Promise((r) => setTimeout(r, 300)); nodeRepl.write('done');");
  await until(() => mcp.of("typed").length === 1, "the text");
  const { state } = mcp.of("pill")[0];
  assert.deepEqual([state.name, state.display, state.seconds, mcp.of("typed")[0].keys], ["Maple", 7, HELD_SECONDS, state.owner]);
  // Never two at the keyboard.
  assert.match((await mcp.js("await cua.screen.getScreenshot(); await cua.screen.typeText('mine')", "s2", { name: "Fig", color: "#2E906A" })).text, /Session "s1" is using the screen/);
  forward();
  // Given back with its end, while its call goes on.
  await until(() => mcp.of("pill").length === 2, "its end");
  assert.ok(mcp.of("pill")[1].state.seconds <= KEYS_SECONDS);
  assert.equal((await mcp.js("await cua.screen.getScreenshot()", "s2", { name: "Fig", color: "#2E906A" })).error, false);
  assert.match((await mcp.answer(id)).text, /done/);
}));

test("a field's value that has to be typed with the person's keyboard claims the screen too", () => using(async (mcp) => {
  mcp.backend.setValue = async ({ value, keys }) => {
    if (keys === "ask") throw new SkyError("needs_screen", "It has to come forward.", { display: 7 });
    mcp.backend.events.push({ type: "value", value, keys });
  };
  assert.equal((await mcp.js("const app = await cua.getApp('Notes'); await app.setValue(1, 'changed');")).error, false);
  const { state } = mcp.of("pill")[0];
  assert.deepEqual([state.name, state.display, mcp.of("value")], ["Maple", 7, [{ type: "value", value: "changed", keys: state.owner }]]);
}));

test("text that the app takes in the background claims nothing, and while another session has the screen it is refused in one line where it needs the keyboard", () => using(async (mcp) => {
  assert.equal((await mcp.js("const app = await cua.getApp('Notes'); await app.typeText('hello'); await app.pressKey('Return');")).error, false);
  assert.deepEqual(mcp.of("pill"), []);
  const holder = mcp.start("await cua.screen.getScreenshot(); await new Promise((r) => setTimeout(r, 500)); nodeRepl.write('kept');");
  await until(() => shown(mcp).length === 1, "the holder");
  const press = mcp.backend.pressKey;
  mcp.backend.pressKey = async (act) => { if (act.keys === "ask") throw new SkyError("needs_screen", "It has to come forward."); return press(act); };
  assert.match((await mcp.js("const other = await cua.getApp('Notes'); await other.pressKey('w');", "s2", { name: "Fig", color: "#2E906A" })).text, /Session "s1" is using the screen/);
  assert.match((await mcp.answer(holder)).text, /kept/);
  assert.equal(mcp.of("key").filter((one) => one.key === "w").length, 0);
}));

test("the person's Stop ends the key an attached app holds with their keyboard", () => using(async (mcp) => {
  let letGo;
  mcp.backend.pressKey = async ({ keys }) => {
    if (keys === "ask") throw new SkyError("needs_screen", "It has to come forward.");
    mcp.backend.events.push({ type: "key" });
    await new Promise((resolve) => { letGo = resolve; });
  };
  mcp.backend.stopActs = async () => { mcp.backend.events.push({ type: "stop_acts" }); letGo(); };
  const id = mcp.start("const app = await cua.getApp('Notes'); await app.pressKey('w', { durationMs: 10000 });");
  await until(() => mcp.of("key").length === 1, "the key");
  mcp.backend.pressStop();
  assert.match((await mcp.answer(id)).text, /pressed Stop/);
  assert.equal(mcp.of("stop_acts").length, 1);
}));

test("keys go with the display of the app in front, and so does the sign", () => using(async (mcp) => {
  const [main] = mcp.backend.screen.displays;
  main.id = 11;
  mcp.backend.screen.front = "Notes";
  mcp.backend.screen.displays.push({ ...main, id: 22, x: -800, y: -600, main: false });
  await mcp.js("await cua.screen.getScreenshot({ display: 0 }); await cua.screen.getScreenshot({ display: 1 });");
  assert.equal(mcp.of("pill").at(-1).state.display, 22);
  await mcp.js("await cua.screen.pressKey('w')");
  assert.equal(mcp.of("pill").at(-1).state.display, 11);
}));

test("a Stop after the script has ended leaves what one during it does: a new runtime and no area kept", () => using(async (mcp) => {
  let letGo;
  mcp.backend.pressKey = () => new Promise((resolve) => { mcp.backend.events.push({ type: "key" }); letGo = resolve; });
  mcp.backend.stopActs = async () => letGo();
  const id = mcp.start("globalThis.kept = 1; const app = await cua.getApp('Notes'); await cua.screen.getScreenshot({ area: [10, 10, 100, 100], lock: true }); void app.pressKey('w', { durationMs: 9000 }); await new Promise((r) => setTimeout(r, 200));");
  await until(() => mcp.of("key").length === 1, "the key");
  await pause(500);
  mcp.backend.pressStop();
  await mcp.answer(id);
  mcp.tell("notifications/opensky/screen-ended", { _meta: { "moss/session": "s1" } });
  const after = await mcp.js("nodeRepl.write(typeof globalThis.kept); await cua.screen.getScreenshot();");
  assert.match(after.text, /undefined/);
  assert.doesNotMatch(after.text, /locked on display/);
}));

test("a session without a name is free again at its end, and at a reset", () => using(async (mcp) => {
  const nameless = (code) => mcp.start(code, undefined, null);
  for (const free of [() => mcp.tell("notifications/opensky/screen-ended", {}), () => mcp.reset()]) {
    await mcp.answer(nameless("await cua.screen.getScreenshot()"));
    mcp.backend.pressStop();
    assert.match((await mcp.answer(nameless("nodeRepl.write('x')"))).text, /pressed Stop/);
    await free();
    assert.match((await mcp.answer(nameless("nodeRepl.write('free')"))).text, /free/);
  }
}));

test("a driver may say something nobody asked for", async () => {
  const script = 'process.stdout.write(JSON.stringify({ event: "stop_pressed", owner: 5 }) + "\\n"); process.stdin.on("data", (d) => { const m = JSON.parse(d); process.stdout.write(JSON.stringify({ id: m.id, ok: true, result: {} }) + "\\n"); });';
  const client = new DriverClient(process.execPath, ["-e", script]);
  const heard = [];
  client.onEvent = (event, message) => heard.push(event, message.owner);
  await client.request("ping");
  await until(() => heard.length === 2, "the event");
  assert.deepEqual(heard, ["stop_pressed", 5]);
  await client.close();
});
