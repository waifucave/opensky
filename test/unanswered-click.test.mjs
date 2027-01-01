// The same target in the same unchanged window yields one observation, including over reads.
import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { calls } from "../src/call-context.mjs";
import { createDispatch, unansweredAct } from "../src/cua.mjs";
import { SkyError } from "../src/errors.mjs";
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
  assert.match(unansweredAct("click", true), /`cua\.screen\.attach\(name\)` works in its window with the person's own mouse/);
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

test("an act an attached app takes in no way without the person's mouse: one line, and the foreground mode is named only where there is one", async () => {
  const line = "Files doesn't take a right click there in the background. Nothing was done.";
  const refused = async (hooks) => {
    const backend = createMemoryBackend();
    const input = [];
    backend.click = async () => { throw new SkyError("no_background_way", line); };
    backend.screenInput = async (act) => { input.push(act); };
    const cua = createDispatch(new Sky(backend), { host: "moss", elicit: async () => true, ...hooks });
    let said = "";
    try { await cua.dispatch("app", { appId: "Notes", method: "getAXState" }); await cua.dispatch("app", { appId: "Notes", method: "click", payload: { x: 20, y: 30, mouse_button: "right" } }); } catch (error) { said = error.message; }
    assert.deepEqual(input, [], "it is never switched to by itself");
    return said;
  };
  assert.equal(await refused({}), line);
  const host = { need: async () => {} };
  const said = await refused({ access: () => host });
  assert.ok(said.startsWith(`${line} \`cua.screen.attach(name)\` is the other way`), said);
  assert.match(said, /the person's own mouse/);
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

// An app that draws its own picture, as the Mac's driver tells of a click there: `bare`, nothing it lists took it. `answers` is what the window showed, in turn.
async function drawn(answers, run, { id = "com.example.canvas", displayName = "Canvas", access = true } = {}) {
  const backend = createMemoryBackend(), pressed = [];
  backend.configure("Notes", { id, displayName, isRunning: true });
  backend.click = async () => { pressed.push("background"); return { ok: true, bare: true, ...answers.shift() }; };
  backend.screenInput = async () => { pressed.push("mouse"); };
  const cua = createDispatch(new Sky(backend), { host: "moss", ...(access ? { access: () => ({ need: async () => {}, say: async () => "allow" }) } : {}) });
  const as = (session, work) => calls.run({ meta: { "moss/session": session } }, work);
  const open = async (session = "one") => said(await as(session, () => cua.dispatch("getApp", { target: displayName }))).slice(0, -1).join("");
  const click = async (x = 200, session = "one") => said(await as(session, () => cua.dispatch("app", { appId: displayName, method: "click", payload: { x, y: 20 } }))).join("");
  await run({ open, click, pressed });
}
const STILL = { changed: false }, SEEN = { changed: true }, UNKNOWN = { repainted: true };

test("BlueStacks is said to take presses only from the real mouse as it is opened, and again after a press that was sent to it, whatever its picture did", async () => {
  await drawn([STILL, UNKNOWN, SEEN], async ({ open, click, pressed }) => {
    const note = await open();
    assert.match(note, /^BlueStacks takes presses only from the real mouse: one sent in the background does nothing\. Begin in the foreground on its window: `const win = await cua\.screen\.attach\("BlueStacks"\)`/);
    for (const x of [15, 15, 30]) assert.match(await click(x), /^The click was sent in the background, where BlueStacks is known to take none\. Work in the foreground on its window: `const win = await cua\.screen\.attach\("BlueStacks"\)`/);
    assert.deepEqual(pressed, ["background", "background", "background"], "one press for each call, none by itself with the mouse");
  }, { id: "com.now.gg.BlueStacks", displayName: "BlueStacks" });
  await drawn([STILL], async ({ open }) => assert.match(await open(), /Working with the real mouse is not available here, so tell the person/), { id: "com.now.gg.BlueStacks", displayName: "BlueStacks", access: false });
});

test("a press that nothing in the list took and that changed nothing names the window's foreground, claims no failure, and is remembered for that app in that session", async () => {
  await drawn([STILL, {}], async ({ open, click, pressed }) => {
    assert.equal(await open(), "");
    const text = await click();
    assert.match(text, /nothing in its window changed at that place, and the app lists nothing to press there\. It may take presses only from the real mouse\. Check first whether it arrived; before repeating it, attach the window in the foreground: `const win = await cua\.screen\.attach\("Canvas"\)`/);
    assert.doesNotMatch(text, /failed|did not arrive|does not take/);
    assert.match(await open(), /^An earlier press in the background changed nothing in Canvas, .*If it didn't arrive, begin in the foreground on its window/);
    assert.equal(await open("two"), "", "another session hears nothing of it");
    assert.deepEqual(pressed, ["background"]);
  });
});

test("an app that was seen to take a press in the background stays there", async () => {
  await drawn([SEEN, STILL], async ({ open, click }) => {
    assert.equal(await click(), "");
    assert.equal(await click(40), unansweredAct("click", true));
    assert.equal(await open(), "");
  });
  await drawn([STILL, SEEN], async ({ open, click }) => {
    assert.match(await click(), /It may take presses only from the real mouse/);
    assert.equal(await click(40), "");
    assert.equal(await open(), "");
  });
});

test("a picture that moves by itself tells nothing: no word of a press, and nothing is remembered", async () => {
  await drawn([UNKNOWN], async ({ open, click }) => {
    assert.equal(await click(), "");
    assert.equal(await open(), "");
  });
});
