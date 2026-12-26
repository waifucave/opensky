import test from "node:test";
import assert from "node:assert/strict";
import { calls } from "../src/call-context.mjs";
import { Sky, waitForTyping } from "../src/sky.mjs";
import { SkyError } from "../src/errors.mjs";
import { createDispatch } from "../src/cua.mjs";
import { createMacosBackend } from "../src/backends/macos.mjs";
import { createDesktopBackend } from "../src/backends/desktop.mjs";
import { contours, mark } from "../src/pointer-art.mjs";
import { withPointer } from "../src/pointer.mjs";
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
  assert.deepEqual(click.pointer.outline[0].slice(0, 2), [0, 0]);
  assert.ok(!events.some((e) => e.cmd === "pointer"), "no extra drawing request");
  await b.act("drag", { from_x: 12, from_y: 29, to_x: 33, to_y: 42 });
  const drag = events.find((e) => e.cmd === "drag").pointer;
  assert.equal(drag.id, two.id);
  assert.deepEqual(drag.at, [12, 29]);
  assert.deepEqual(drag.to, [33, 42]);
  a.sky.endScreen(null);
  assert.deepEqual(events.at(-1).pointer, { id: one.id, kind: "done", mark: [] });
  b.sky.resetSession();
  assert.deepEqual(events.at(-1).pointer, { id: two.id, kind: "hide", mark: [] });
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

test("typing and key marks carry no text, and a refusal is distinct", async () => {
  const { events, session } = setup();
  const a = session();
  await a.read({ color: "not a colour" });
  await a.act("typeText", { text: "example" });
  const typing = events.at(-1).pointer;
  assert.equal(typing.kind, "type");
  assert.equal(typing.color, "#1767D2");
  assert.ok(!JSON.stringify(typing).includes("example"));
  await a.act("pressKey", { key: "cmd+s" });
  assert.equal(events.at(-1).pointer.kind, "key");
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

test("the wait mark stays through a typing pause and only the ready click is sent", async () => {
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
    assert.equal(events.at(-1).pointer.hold, true);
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

test("one drawing accepts curves and cutouts, and arrows follow all four scroll directions", () => {
  const paths = contours("M3 3 Q4 5 5 6 C6 7 8 9 10 11 Z M6 6 L8 9 L9 6 Z", [3,3]);
  assert.deepEqual(paths[0].slice(-2), [7, 8]);
  assert.deepEqual(paths[1], [3, 3, 5, 6, 6, 3]);
  for (const [direction, end] of [["down", [0,5]], ["up", [0,-5]], ["left", [-5,0]], ["right", [5,0]]]) {
    assert.deepEqual(mark("scroll", direction)[1].slice(2, 4).map((v) => v || 0), end);
  }
});
