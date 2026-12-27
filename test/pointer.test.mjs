import test from "node:test";
import assert from "node:assert/strict";
import { calls } from "../src/call-context.mjs";
import { Sky, waitForTyping } from "../src/sky.mjs";
import { SkyError } from "../src/errors.mjs";
import { createDispatch } from "../src/cua.mjs";
import { createMacosBackend } from "../src/backends/macos.mjs";
import { createDesktopBackend } from "../src/backends/desktop.mjs";
import { paintings, pointerWire } from "../src/pointer-art.mjs";
import { pose, timeline } from "../src/pointer-motion.mjs";
import { pngSize } from "../src/png.mjs";
import { inflateSync } from "node:zlib";
import { pointerKind, withPointer } from "../src/pointer.mjs";
import { createMossSessions } from "../src/repl/moss-sessions.mjs";

function setup(platform = "macos") {
  const events = [];
  const windowRef = { id: 33, pid: 44, screenX: -600, screenY: 41, width: 500, height: 300 };
  const app = { id: "Fixture", displayName: "Fixture", pid: 44 };
  const client = {
    connected: true,
    async request(cmd, params = {}) {
      events.push({ cmd, ...params });
      if (cmd === "tree") return { snapshot: { app: app.id, nodes: [], window: windowRef, windowRef } };
      return { app };
    },
  };
  const backend = platform === "macos" ? createMacosBackend({ client }) : createDesktopBackend({ platform, client, combo: (key) => key });
  function session() {
    const sky = new Sky(backend);
    const cua = createDispatch(sky, { elicit: async () => true });
    const run = (name, args, who) => calls.run({ meta: { "opensky/who": who } }, () => cua.dispatch(name, args));
    return {
      sky,
      read: (who) => run("getApp", { target: app.id }, who),
      act: (method, payload, who) => run("app", { appId: app.id, method, payload }, who),
    };
  }
  return { session, events, backend, app };
}

for (const platform of ["macos", "windows", "linux"]) test(platform + " draws at the click, in the colour of the session", async () => {
  const { events, session } = setup(platform);
  const a = session(), b = session();
  const who = { color: "#AABBCC", darkColor: "#DDEEFF" };
  await Promise.all([a.read(who), b.read()]);
  const [one, two] = events.filter((e) => e.cmd === "tree").map((e) => e.pointer);
  assert.notEqual(one.id, two.id);
  assert.equal(one.kind, "think");
  assert.equal(two.color, "#1767D2");
  await a.act("click", { x: 41, y: 120, click_count: 2 }, who);
  const click = events.find((e) => e.cmd === "click");
  assert.equal(click.pointer.id, one.id);
  assert.equal(click.pointer.color, who.color);
  assert.equal(click.pointer.darkColor, who.darkColor);
  assert.equal(click.pointer.kind, "double");
  assert.deepEqual(click.pointer.at, [41, 120]);
  assert.equal(click.x, -559);
  assert.equal(click.y, 161);
  assert.deepEqual(Object.keys(click.pointer).sort(), ["at","color","darkColor","id","kind","window"]);
  assert.ok(!events.some((e) => e.cmd === "pointer"), "no extra drawing request");
  await b.act("drag", { from_x: 12, from_y: 29, to_x: 33, to_y: 42 });
  const drag = events.find((e) => e.cmd === "drag").pointer;
  assert.equal(drag.id, two.id);
  assert.deepEqual(drag.at, [12, 29]);
  assert.deepEqual(drag.to, [33, 42]);
  a.sky.endScreen(null);
  assert.deepEqual(events.at(-1).pointer, { id: one.id, kind: "done" });
  b.sky.resetSession();
  assert.deepEqual(events.at(-1).pointer, { id: two.id, kind: "hide" });
});

test("there is no pointer in foreground work or when the person switches it off", async () => {
  const { events, backend, app, session } = setup();
  const a = session();
  await a.read();
  await a.sky.pointer.run(a.sky, "screen", {}, () => backend.tree(app));
  assert.equal(events.at(-2).pointer.kind, "hide");
  assert.equal(events.at(-1).pointer, undefined);
  await a.read();
  await a.act("click", { x: 3, y: 10 }, { pointer: false });
  assert.equal(events.filter((e) => e.cmd === "pointer").at(-1).pointer.kind, "hide");
  assert.equal(events.find((e) => e.cmd === "click").pointer, undefined);
});

test("typing and shortcuts leave the glass still, and a refusal is distinct", async () => {
  const { events, session } = setup();
  const a = session();
  await a.read({ color: "not a colour" });
  await a.act("typeText", { text: "example" });
  const typing = events.at(-1).pointer;
  assert.equal(typing.kind, "rest");
  assert.equal(typing.color, "#1767D2");
  assert.ok(!JSON.stringify(typing).includes("example"));
  await a.act("pressKey", { key: "cmd+s" });
  assert.equal(events.at(-1).pointer.kind, "rest");
  assert.ok(!Object.hasOwn(events.at(-1).pointer, "combo"));
  await assert.rejects(a.act("click", { x: 0, y: 0, click_count: -1 }));
  assert.equal(events.at(-1).pointer.kind, "refused");
});

test("a read that finishes after the session ends can't put the arrow back", async () => {
  const { session } = setup();
  const { sky } = session();
  await sky.pointer.run(sky, "getApp", {}, async () => {
    sky.endScreen(null);
    assert.equal(withPointer("tree", {}).pointer, undefined);
  });
});

test("the waiting light stays through a typing pause and only the ready click is sent", async () => {
  const { backend, session, events } = setup();
  const a = session();
  await a.read();
  const click = backend.click;
  let busy = true;
  backend.click = (input) => {
    if (busy) throw new SkyError("person_active", "typing", { typingInFront: { pid: 44, ms: 1 } });
    return click(input);
  };
  backend.typingPause = async (pid) => {
    assert.equal(pid, 44);
    assert.equal(events.at(-1).pointer.kind, "wait");
    assert.equal(timeline().wait.length, 1, "the waiting light is static");
    busy = false;
    return 0;
  };
  await a.act("click", { x: 5, y: 10 });
  assert.equal(events.filter((e) => e.cmd === "click").length, 1);
});

test("Stop cancels a typing wait, including one with a pending helper reply", async () => {
  const error = new SkyError("person_active", "typing", { typingInFront: { pid: 44, ms: 1 } });
  const abort = new AbortController();
  const pause = async () => {
    abort.abort();
    return new Promise(() => {});
  };
  await assert.rejects(waitForTyping({ error, signal: abort.signal, pause, deadline: performance.now() + 15000 }), { code: "stopped" });
  await assert.rejects(waitForTyping({ error, deadline: performance.now() + 20, pause: () => new Promise(() => {}) }), { code: "person_active" });
});

test("ordinary person activity keeps the original eight waits", async () => {
  const { backend, session } = setup();
  const a = session();
  await a.read();
  const delays = [];
  a.sky.sleep = async (ms) => delays.push(ms);
  backend.click = async () => { throw new SkyError("person_active", "in front"); };
  await assert.rejects(a.act("click", { x: 5, y: 10 }), { code: "person_active" });
  assert.deepEqual(delays, Array(8).fill(400));
});

test("the host ends one of two attached sessions and switches off the other on its next call", async () => {
  const { events, backend } = setup("linux");
  const sessions = createMossSessions(new Sky(backend), { host: "moss" });
  const call = (session, who, code) => sessions.eval(code, { meta: { "moss/session": session, "opensky/who": who } });
  try {
    const read = "await cua.getApp('Fixture')";
    for (const [name, color] of [["Maple", "#D15F0C"], ["Fig", "#2E906A"]]) {
      const result = await call(name, { name, color }, read);
      assert.equal(result.isError, false, result.text);
    }
    const [one, two] = events.filter((e) => e.cmd === "tree").map((e) => e.pointer);
    assert.notEqual(one.id, two.id);
    assert.equal(one.color, "#D15F0C");
    assert.equal(two.color, "#2E906A");
    assert.equal(events.filter((e) => e.cmd === "pointer").length, 0, "between cells both pointers stay");
    sessions.endScreen("Maple");
    assert.equal(events.at(-1).pointer.id, one.id);
    assert.equal(events.at(-1).pointer.kind, "done");
    await call("Fig", { pointer: false }, "1 + 1");
    assert.equal(events.at(-1).pointer.id, two.id);
    assert.equal(events.at(-1).pointer.kind, "hide");
  } finally { await sessions.close(); }
});

test("either mouse button or the attached menu command uses the same press", () => {
  for (const button of ["left","right","r"]) assert.equal(pointerKind("click",{button,count:1}),"click");
  assert.equal(pointerKind("secondary",{action:"show menu"}),"click");
  assert.equal(pointerKind("scroll",{direction:"up"}),"rest");
});

test("the two dips, one sway, straight and curved travel and blurred ends follow the same clock", () => {
  assert.equal(pose("click",60).size,.85);
  assert.deepEqual(pose("click",80).layers.at(-1),[2,1]);
  assert.equal(pose("click",240).size,1);
  assert.equal(pose("double",60).size,.85);
  assert.ok(pose("double",190).size > .95);
  assert.equal(pose("double",230).size,.85);
  assert.equal(pose("double",410).size,1);
  assert.equal(pose("think",350).angle,.0975);
  assert.deepEqual(pose("think",700).layers.at(-1),[1,1]);
  assert.deepEqual(pose("think",1400).layers,pose("rest",0).layers);
  assert.equal(pose("short",170).progress,.5);
  assert.equal(pose("short",170).arc,undefined);
  assert.equal(pose("long",310).arc,.085);
  assert.equal(pose("long",310).stretch,.2);
  assert.equal(pose("long",310).turn,1);
  assert.equal(pose("short",340).progress,1);
  assert.deepEqual(pose("appear",0).layers,[]);
  assert.ok(pose("appear",100).layers.some(([i]) => i >= 17));
  assert.deepEqual(pose("done",450).layers,[]);
  for (const kind of ["rest","wait","quiet-think","quiet-appear","quiet-short","quiet-long"]) {
    assert.equal(timeline()[kind].length,1,kind);
  }
});

test("refusal turns around the centre of the glass, then only its colour changes", () => {
  for (let ms = 0; ms <= 1200; ms += 10) {
    const p = pose("refused",ms);
    const q = pose("refused",ms,true);
    const a = p.angle ?? 0;
    assert.ok(Math.abs(a) <= .17001*Math.max(0,1-ms/420) + .00001);
    assert.ok(Math.abs((p.x ?? 0)+9.5*Math.cos(a)-11*Math.sin(a)-9.5) < .0001);
    assert.ok(Math.abs((p.y ?? 0)+9.5*Math.sin(a)+11*Math.cos(a)-11) < .0001);
    assert.deepEqual(q,{ layers:p.layers });
    if (ms >= 70 && ms <= 750) assert.deepEqual(p.layers,[[16,1],[0,1],[4,1]]);
  }
  assert.deepEqual(pose("refused",1200),pose("rest",0));
  assert.ok(!timeline().refused.some(({ms}) => ms > 420 && ms < 750));
});

function pixels(base64) {
  const b = Buffer.from(base64,"base64"), n = b.readUInt32BE(16);
  const bytes = inflateSync(b.subarray(41,41+b.readUInt32BE(33)));
  return (x,y) => [...bytes.subarray(y*(4*n+1)+4*x+1,y*(4*n+1)+4*x+5)];
}

test("all five lights have three scales, a clear edge, and colour even for a near-red refusal", () => {
  const blue = paintings("#1767D2");
  assert.equal(blue.length,20);
  for (const [i,image] of blue.slice(0,15).entries()) {
    const size = 32*(1+Math.floor(i/5));
    assert.deepEqual(pngSize(Buffer.from(image,"base64")),{width:size,height:size});
  }
  assert.equal(new Set(blue.slice(0,5)).size,5);
  const standard = pixels(blue[4]), red = paintings("#EC1121"), brighter = pixels(red[4]);
  const dark = pixels(paintings("#080706")[0]), pale = pixels(paintings("#fffaf8")[0]);
  const brightness = (pixel) => pixel.slice(0,3).reduce((a,b) => a+b);
  let hot = 0, rim = 0, contrast = 0;
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const p = standard(x,y);
    if (p[3] < 240) continue;
    if (p[0] > p[1]+70 && brightness(brighter(x,y)) > brightness(p)+60) hot++;
    if (Math.min(...p.slice(0,3)) > 210) rim++;
    if (brightness(pale(x,y)) > brightness(dark(x,y))+120) contrast++;
  }
  assert.ok(hot > 35 && rim > 3 && contrast > 35,JSON.stringify({hot,rim,contrast}));
});

test("each driver receives the paintings once, reusing them across agents and refreshing on reconnect", () => {
  const stream = {}, input = { pointer:{ kind:"think", color:"#1767D2", darkColor:"#63C5FC" } };
  const initial = pointerWire(stream,input).pointer;
  assert.ok(initial.motion && initial.install && initial.day !== initial.night);
  assert.equal(paintings("#1767d2"),initial.install[initial.day]);
  assert.equal(pointerWire(stream,input).pointer.install,undefined);
  assert.equal(pointerWire(stream,input).pointer.motion,undefined);
  assert.ok(JSON.stringify(pointerWire(stream,input)).length < 150);
  assert.ok(pointerWire({},input).pointer.install);
  assert.deepEqual(pointerWire(stream,{ pointer:{kind:"hide"} }),{ pointer:{kind:"hide"} });
});

for (const platform of ["macos", "windows", "linux"]) test(platform + " tells a host that asks where the pointer is in the window's picture", async () => {
  const { session, app } = setup(platform);
  const { sky } = session();
  const told = [];
  const cua = createDispatch(sky, { elicit: async () => true, hostTakes: (kind) => kind === "look", looked: (_session, look) => told.push(look) });
  const run = (name, args) => calls.run({ meta: { "moss/session": "s_1" } }, () => cua.dispatch(name, args));
  await run("getApp", { target: app.id });
  await run("app", { appId: app.id, method: "click", payload: { x: 125, y: 150 } });
  assert.deepEqual(told.at(-1), { app: "Fixture", pointer: { x: 0.25, y: 0.5 } });
  await run("app", { appId: app.id, method: "drag", payload: { from_x: 0, from_y: 0, to_x: 250, to_y: 75 } });
  assert.deepEqual(told.at(-1).pointer, { x: 0.5, y: 0.25 }, "where the drag ended");
});

test("a Wayland session has no pointer to tell of", { skip: process.platform !== "linux" }, async () => {
  const was = process.env.XDG_SESSION_TYPE;
  process.env.XDG_SESSION_TYPE = "wayland";
  try {
    const { session, app } = setup("linux");
    const told = [];
    const cua = createDispatch(session().sky, { elicit: async () => true, hostTakes: (kind) => kind === "look", looked: (_session, look) => told.push(look) });
    const run = (name, args) => calls.run({ meta: { "moss/session": "s_1" } }, () => cua.dispatch(name, args));
    await run("getApp", { target: app.id });
    await run("app", { appId: app.id, method: "click", payload: { x: 125, y: 150 } });
    assert.equal(told.at(-1).pointer, undefined);
  } finally { if (was === undefined) delete process.env.XDG_SESSION_TYPE; else process.env.XDG_SESSION_TYPE = was; }
});
