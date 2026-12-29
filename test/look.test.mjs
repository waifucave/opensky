import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createLooks, inFrame, inWindow } from "../src/look.mjs";
import { attachMcp } from "../src/repl/server.mjs";
import { Sky } from "../src/sky.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";

test("a point of a window, of a display and of an area of it is a part of the picture; one outside is none", () => {
  assert.deepEqual(inWindow([125, 150], { width: 500, height: 300 }), { x: 0.25, y: 0.5 });
  assert.equal(inWindow([501, 10], { width: 500, height: 300 }), undefined);
  assert.equal(inWindow(null, { width: 500, height: 300 }), undefined);
  const display = { x: -1000, y: 100, width: 1000, height: 500 };
  assert.deepEqual(inFrame({ x: -750, y: 350 }, { display }), { x: 0.25, y: 0.5 });
  assert.deepEqual(inFrame({ x: -750, y: 350 }, { display, crop: { x: 200, y: 200, width: 100, height: 100 } }), { x: 0.5, y: 0.5 });
  assert.equal(inFrame({ x: -10, y: 350 }, { display, crop: { x: 200, y: 200, width: 100, height: 100 } }), undefined);
});

test("one word a second, the newest of each part, after the one who acted has gone on", () => {
  const sent = [], soon = [], timers = [];
  let time = 0;
  const looks = createLooks({ send: (look) => sent.push(look), now: () => time, later: (fn) => soon.push(fn), wait: (fn, ms) => { timers.push([fn, ms]); return {}; }, stop: () => {} });
  looks.note("s_1", { app: "Notes", image: Uint8Array.of(1, 2, 3) });
  looks.note("s_1", { app: "Notes", pointer: { x: 0.5, y: 0.5 } });
  assert.deepEqual(sent, [], "nothing before it");
  soon.shift()();
  assert.deepEqual(sent, [{ session: "s_1", app: "Notes", pointer: { x: 0.5, y: 0.5 }, image: "AQID" }]);
  time = 400;
  looks.note("s_1", { app: "Notes", pointer: { x: 0.1, y: 0.1 } });
  looks.note("s_1", { app: "Mail" });
  assert.equal(timers.length, 1);
  assert.equal(timers[0][1], 600);
  timers[0][0]();
  assert.deepEqual(sent.at(-1), { session: "s_1", app: "Mail" }, "another app has not the first one's pointer");
  looks.note("s_1", { app: "Mail" });
  looks.end("s_1");
  timers.at(-1)[0]();
  assert.equal(sent.length, 2, "nothing once it is done");
  looks.note(null, { app: "Mail" });
  assert.equal(soon.length, 0, "a caller without a name is told of to nobody");
});

/** A host over the real server and the backend in memory; every question about access is answered with yes. */
async function host(takes) {
  const input = new PassThrough(), output = new PassThrough();
  const attached = await attachMcp({ input, output, sky: new Sky(createMemoryBackend()), host: "moss", modules: false });
  const heard = [], answers = new Map();
  let rest = "";
  const say = (m) => input.write(JSON.stringify(m) + "\n");
  output.on("data", (chunk) => {
    rest += chunk;
    for (let at = rest.indexOf("\n"); at >= 0; at = rest.indexOf("\n")) {
      const m = JSON.parse(rest.slice(0, at));
      rest = rest.slice(at + 1);
      heard.push(m);
      if (m.method === "elicitation/create") say({ jsonrpc: "2.0", id: m.id, result: { action: m.params._meta["opensky/access"].kind === "aside" ? "decline" : "accept" } });
      else if (m.id != null) answers.get(m.id)?.(m);
    }
  });
  let id = 100;
  const ask = (method, params) => new Promise((resolve) => { answers.set(++id, resolve); say({ jsonrpc: "2.0", id, method, params }); });
  await ask("initialize", { protocolVersion: "2025-06-18", capabilities: { experimental: { "opensky/access": { version: 1, ...takes } } } });
  const js = (code) => ask("tools/call", { name: "js", arguments: { code, title: "Look" }, _meta: { "moss/session": "s_1" } });
  const looks = () => heard.filter((m) => m.method === "notifications/opensky/look").map((m) => m.params._meta["opensky/access"]);
  return { js, looks, heard, end: () => attached.shutdown() };
}

const script = `const apps = await cua.listApps(); const app = await cua.getApp(apps[0].name ?? apps[0].id ?? apps[0]);
await app.getScreenshot(); await app.click([10, 10]); await app.typeText("a secret"); "done"`;

test("a host that asks hears the app, its picture and the pointer's place, and never what was typed", async () => {
  const h = await host({ look: true });
  try {
    const answer = await h.js(script);
    assert.equal(answer.result.isError, false, JSON.stringify(answer.result).slice(0, 600));
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const looks = h.looks();
    assert.ok(looks.length >= 1 && looks.length <= 3, `${looks.length} words`);
    for (const look of looks) {
      assert.equal(look.version, 1);
      assert.equal(look.kind, "look");
      assert.equal(look.session, "s_1");
      assert.equal(typeof look.app, "string");
    }
    assert.ok(looks.some((look) => typeof look.image === "string" && look.image.length > 0));
    assert.ok(!JSON.stringify(looks).includes("a secret"));
  } finally { await h.end(); }
});

test("a host that doesn't ask hears nothing of it", async () => {
  const h = await host({});
  try {
    await h.js(script);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(h.looks(), []);
  } finally { await h.end(); }
});

test("the whole screen is told with its display, its picture and the pointer's place after a click", async () => {
  const h = await host({ look: true });
  try {
    const answer = await h.js('await cua.screen.getScreenshot(); await cua.screen.click([40, 30]); "done"');
    assert.equal(answer.result.isError, false, JSON.stringify(answer.result).slice(0, 600));
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const looks = h.looks();
    assert.ok(looks.length >= 1);
    assert.ok(looks.every((look) => look.display === 0 && look.app === undefined), JSON.stringify(looks).slice(0, 300));
    assert.ok(looks.some((look) => look.image?.length > 0));
    const { pointer } = looks.at(-1);
    assert.ok(pointer.x > 0 && pointer.x < 1 && pointer.y > 0 && pointer.y < 1);
  } finally { await h.end(); }
});
