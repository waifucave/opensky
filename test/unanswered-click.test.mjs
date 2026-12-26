// The same target in the same unchanged window yields one observation, including over reads.
import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { createDispatch, unansweredAct } from "../src/cua.mjs";
import { Sky } from "../src/sky.mjs";

async function using(changed, hooks, run) {
  const backend = createMemoryBackend();
  const looks = [];
  const click = backend.click;
  backend.click = async (args) => { looks.push(args.look); await click(args); return changed === undefined ? { ok: true } : args.look ? { ok: true, changed } : { ok: true }; };
  const cua = createDispatch(new Sky(backend), { elicit: async () => true, ...hooks });
  const act = (method, payload = {}) => cua.dispatch("app", { appId: "Notes", method, payload });
  await act("getAXState", { emit: false });
  await run({ backend, act, click: () => act("click", { x: 200, y: 20 }), read: () => act("getAXState", { emit: false }), looks });
}
const said = (result) => (result.emits ?? []).map((item) => item.text);

test("the focus click before typing skips the window check and preserves the next explicit check", async () => {
  await using(false, { host: "moss" }, async ({ act, click, looks }) => {
    assert.deepEqual(said(await act("typeText", { element_index: 1, text: "draft" })), []);
    assert.deepEqual(looks, [false]);
    assert.equal(said(await click()).length, 1);
    assert.deepEqual(looks, [false, true]);
  });
});

test("Codex keeps clicks and drags silent without inspecting window changes", async () => {
  const backend = createMemoryBackend();
  const looks = [];
  backend.click = backend.drag = async ({ look }) => { looks.push(look); return { changed: false }; };
  const cua = createDispatch(new Sky(backend), { host: "codex", elicit: async () => true });
  const act = (method, payload) => cua.dispatch("app", { appId: "Notes", method, payload });
  await act("getAXState");
  assert.deepEqual(await act("click", { x: 20, y: 30 }), { value: null });
  await act("getAXState");
  assert.deepEqual(await act("drag", { from_x: 20, from_y: 30, to_x: 40, to_y: 50 }), { value: null });
  assert.deepEqual(looks, [false, false]);
});

test("nothing changed: the click is no error, and the agent reads that nothing changed and what is left", async () => {
  await using(false, {}, async ({ click }) => {
    const [text, ...more] = said(await click());
    assert.equal(more.length, 0);
    assert.equal(text, unansweredAct("click", false));
    assert.match(text, /nothing in its window changed/);
    assert.doesNotMatch(text, /cua\.screen/);
  });
});

test("where the whole screen can be asked for, it is named as the other way, with whose mouse it is", () => {
  assert.match(unansweredAct("click", true), /`cua\.screen` works on the whole screen with the person's own mouse/);
});

test("no visible response does not prove that the app missed the input", () => {
  for (const what of ["click", "drag"]) {
    const text = unansweredAct(what, true);
    assert.doesNotMatch(text, /does not take|stays behind|\$\{what\}/);
    assert.match(text, /check.*before.*repeat/i);
  }
});

test("a read alone does not restart the wait for the same target", async () => {
  await using(false, {}, async ({ click, read, looks }) => {
    assert.equal(said(await click()).length, 1);
    assert.equal(said(await click()).length, 0);
    await read();
    assert.equal(said(await click()).length, 0);
    assert.deepEqual(looks, [true, false, false]);
  });
});

test("a click that changed the window, or one the app took through accessibility, says nothing", async () => {
  for (const changed of [true, undefined]) await using(changed, {}, async ({ click }) => assert.deepEqual(await click(), { value: null }));
});

test("a drag says the same", async () => {
  const backend = createMemoryBackend();
  backend.drag = async () => ({ ok: true, changed: false });
  const cua = createDispatch(new Sky(backend), { elicit: async () => true });
  await cua.dispatch("app", { appId: "Notes", method: "getAXState", payload: { emit: false } });
  assert.deepEqual(said(await cua.dispatch("app", { appId: "Notes", method: "drag", payload: { from_x: 20, from_y: 20, to_x: 60, to_y: 60 } })), [unansweredAct("drag", false)]);
});

test("unchanged targets are distinct and survive picture and list reads until content changes", async () => {
  await using(false, {}, async ({ act, backend, click, read, looks }) => {
    await click();
    await act("getScreenshot", { emit: false });
    await click();
    await act("click", { x: 100, y: 80 });
    await read();
    await click();
    const nodes = backend.snapshot("Notes").nodes;
    nodes[1].value = "New body";
    backend.configure("Notes", { nodes });
    await read();
    await click();
    assert.deepEqual(looks, [true, false, true, false, true]);
  });
});

test("a moved window keeps a quiet target, a replacement starts fresh, and a repeat can detect a repaint", async () => {
  const backend = createMemoryBackend(), requests = [];
  backend.click = async ({ look, quiet }) => {
    requests.push([look, quiet]);
    return quiet ? { changed: true } : { changed: false, quiet: "frame-one" };
  };
  const sky = new Sky(backend);
  const read = async () => (await sky.get_app_state({ app: "Notes", capture: false })).text;
  const click = () => sky.click({app:"Notes", x: 10, y: 30});
  await read();
  await click();
  backend.configure("Notes", { window: { ...backend.snapshot("Notes").window, screenX: -500 } });
  await read();
  await click();
  await click();
  backend.configure("Notes", { windowId: 99 });
  await read();
  await click();
  assert.deepEqual(requests, [[true,undefined], [false,"frame-one"], [true,undefined], [true,undefined]]);
});
