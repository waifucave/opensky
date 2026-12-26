// The pill that says who is using this computer: whom it names, how long, and the person's press on its Stop.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ACCESS_META } from "../src/access.mjs";
import { DriverClient } from "../src/backends/driver-client.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { HELD_SECONDS, PILL_SECONDS, cardOf, createPill, whoOf } from "../src/pill.mjs";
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
  const start = (code, session = "s1", who = MAPLE) => call("tools/call", { name: "js", arguments: { code, timeout_ms: 60_000 }, _meta: { "moss/session": session, ...(who ? { "opensky/who": who } : {}) } });
  const answer = async (id) => {
    await until(() => replies.has(id), `the answer to ${id}`);
    const { result } = replies.get(id);
    return { error: result.isError, text: result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n") };
  };
  const js = (...args) => answer(start(...args));
  const of = (type) => backend.events.filter((event) => event.type === type);
  const tell = (method, params) => send({ jsonrpc: "2.0", method, params });
  await until(() => true);
  call("initialize", { protocolVersion: "2025-06-18", capabilities: { experimental: { [ACCESS_META]: { version: 1, ...takes } } }, clientInfo: { name: "test", version: "0" } });
  await until(() => replies.has(1), "the greeting");
  try { await run({ backend, start, answer, js, of, tell, notices }); } finally { attached.close(); }
}
const shown = (mcp) => mcp.of("pill").map(({ state }) => state?.name ?? null);
const LOOP = "await cua.screen.getScreenshot(); for (;;) { await cua.screen.click([500, 400]); await new Promise((r) => setTimeout(r, 15)); }";

test("the pill names who uses the screen, in their colour, from the first look on", () => using(async (mcp) => {
  await mcp.js("await cua.getApp('Notes')");
  assert.deepEqual(shown(mcp), [], "an app in the background takes nothing");
  assert.equal((await mcp.js("await cua.screen.getScreenshot(); await cua.screen.click([500, 400])")).error, false);
  // The look and the click of a call that holds the screen, and its end: from there on the name stays for a while.
  assert.deepEqual(shown(mcp), ["Maple", "Maple", "Maple"]);
  const [{ state }, , last] = mcp.of("pill");
  assert.equal(state.color, "#D15F0C");
  assert.equal(state.seconds, HELD_SECONDS);
  assert.ok(last.state.seconds > PILL_SECONDS - 1 && last.state.seconds <= PILL_SECONDS);
  assert.equal(state.display, mcp.backend.screen.displays[0].id);
}));

test("two after one another: it says who uses it now, and goes with the last of them", () => using(async (mcp) => {
  await mcp.js("await cua.screen.getScreenshot()");
  await mcp.js("await cua.screen.getScreenshot()", "s2", { name: "Fig", color: "#2E906A" });
  mcp.tell("notifications/opensky/screen-ended", { _meta: { "moss/session": "s2" } });
  mcp.tell("notifications/opensky/screen-ended", { _meta: { "moss/session": "s1" } });
  await until(() => shown(mcp).length === 6, "both ends");
  assert.deepEqual(shown(mcp), ["Maple", "Maple", "Fig", "Fig", "Maple", null]);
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
  assert.equal(mcp.of("stop_heard").length, 1);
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
  mcp.backend.pressStop();
  assert.equal((await mcp.js("await cua.screen.getScreenshot()")).error, false);
  assert.equal(mcp.of("stop_heard").length, 1, "the driver works again");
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

test("a host that takes no such word: the call ends the same way, and for a while nothing goes on", () => {
  let time = 0;
  const drawn = [];
  const pill = createPill({ pill: async (state) => { drawn.push(state?.name ?? null); } }, { now: () => time });
  pill.used(null, undefined, 1);
  assert.deepEqual(pill.pressed(), { session: null });
  assert.equal(pill.pressed(), undefined);
  pill.used("s1", { "opensky/who": MAPLE }, 1);
  time += PILL_SECONDS * 2000;
  assert.deepEqual(drawn, ["OpenSky", "Maple"], "a call that goes on keeps it");
  pill.letGo("s1");
  time += PILL_SECONDS * 1000 + 1;
  assert.equal(pill.pressed(), undefined, "it went by itself");
  assert.deepEqual(drawn, ["OpenSky", "Maple", "Maple"]);
});

test("a driver may say something nobody asked for", async () => {
  const script = 'process.stdout.write(JSON.stringify({ event: "stop_pressed" }) + "\\n"); process.stdin.on("data", (d) => { const m = JSON.parse(d); process.stdout.write(JSON.stringify({ id: m.id, ok: true, result: {} }) + "\\n"); });';
  const client = new DriverClient(process.execPath, ["-e", script]);
  const heard = [];
  client.onEvent = (event) => heard.push(event);
  await client.request("ping");
  await until(() => heard.length === 1, "the event");
  assert.deepEqual(heard, ["stop_pressed"]);
  await client.close();
});
