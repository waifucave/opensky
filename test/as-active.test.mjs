// A click or a drag as to the active app: only where the caller says so, once, and the answer claims no more than is known.
import assert from "node:assert/strict";
import test from "node:test";
import { createMacosBackend } from "../src/backends/macos.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { asActiveAnswer, createDispatch } from "../src/cua.mjs";
import { SkyError } from "../src/errors.mjs";
import { guideText, forSystem } from "../src/repl/text.mjs";
import { Sky } from "../src/sky.mjs";

async function using(answer, run, { host = "moss", ready = () => {} } = {}) {
  const backend = createMemoryBackend(), sent = [];
  for (const kind of ["click", "drag"]) {
    backend[kind] = async (args) => {
      sent.push({ kind, asActive: args.asActive === true, look: args.look });
      const said = typeof answer === "function" ? answer(args) : answer;
      if (said instanceof Error) throw said;
      return { ok: true, ...said };
    };
  }
  ready(backend);
  const cua = createDispatch(new Sky(backend), { host, elicit: async () => true });
  await cua.dispatch("app", { appId: "Notes", method: "getAXState", payload: { emit: false } });
  const act = (method, payload) => cua.dispatch("app", { appId: "Notes", method, payload });
  await run({ act, sent, click: (more) => act("click", { x: 200, y: 20, ...more }), drag: (more) => act("drag", { from_x: 20, from_y: 20, to_x: 60, to_y: 60, ...more }) });
}
const said = (result) => (result.emits ?? []).map((item) => item.text).join("");

test("it is off unless the caller asks for it, for that one act", async () => {
  await using({ changed: true }, async ({ click, drag, sent }) => {
    await click();
    await click({ as_active: false });
    await click({ as_active: true });
    await click();
    await drag();
    await drag({ as_active: true });
    assert.deepEqual(sent.map((one) => `${one.kind} ${one.asActive}`), ["click false", "click false", "click true", "click false", "drag false", "drag true"]);
  });
});

test("one request goes out whatever comes of it: no other way and no second press", async () => {
  for (const changed of [true, false, undefined]) {
    await using({ asActive: "behind", changed }, async ({ click, sent }) => {
      await click({ as_active: true });
      assert.equal(sent.length, 1);
    });
  }
  await using(new SkyError("window_changed", "The window changed or closed. Look again before acting."), async ({ click, sent }) => {
    await assert.rejects(click({ as_active: true }), /window changed/);
    assert.equal(sent.length, 1);
  });
});

test("the answer says how it went out and what the window showed, and never that it landed", () => {
  const answer = (seen, screen = true) => asActiveAnswer("click", "Notes", seen, screen);
  assert.equal(answer({ asActive: "behind", changed: true }), "The click was sent as to the active app, with the window of Notes still behind. The window changed there.");
  const still = answer({ asActive: "behind", changed: false });
  assert.match(still, /nothing in the window changed there\. That doesn't tell whether it arrived: check before repeating it\./);
  assert.match(still, /`cua\.screen\.attach\("Notes"\)`/);
  assert.doesNotMatch(answer({ asActive: "behind", changed: false }, false), /cua\.screen/);
  assert.match(answer({ asActive: "behind" }), /Whether it arrived can't be told from here: look\.$/);
  assert.match(answer({ asActive: "front", changed: true }), /^Notes was in front already, so this was an ordinary click\./);
  assert.match(answer({ asActive: "behind", wentThere: true }), /Notes is in front now: the person seems to have gone there themselves\.$/);
  assert.equal(answer({ asActive: "stopped" }), "");
});

test("what the person had to be given back is said, to every host, and also where it could not be", async () => {
  for (const host of ["moss", "codex"]) {
    await using({ asActive: "behind", changed: true, gaveBack: true }, async ({ click }) => {
      assert.match(said(await click({ as_active: true })), /Notes came forward or took the keyboard by itself, and the person was given their window back at once\. What they typed in between can have gone to Notes\./);
    }, { host });
    await using({ asActive: "behind", gaveBack: false }, async ({ drag }) => {
      assert.match(said(await drag({ as_active: true })), /could not be given back\. Tell them/);
    }, { host });
  }
  await using({ asActive: "behind", changed: true }, async ({ click }) => assert.doesNotMatch(said(await click({ as_active: true })), /back/));
});

test("what the window showed gets to the agent", async () => {
  for (const [seen, words] of [[{ changed: true }, /The window changed there\.$/], [{ changed: false }, /nothing in the window changed there/], [{ repainted: true }, /can't be told from here: look\.$/]]) {
    await using({ asActive: "behind", ...seen }, async ({ click, drag }) => {
      assert.match(said(await click({ as_active: true })), words);
      assert.match(said(await drag({ as_active: true })), words);
    });
  }
});

test("another button, a double click, a key and a wrong value are refused with nothing sent", async () => {
  await using({}, async ({ click, drag, sent }) => {
    for (const more of [{ mouse_button: "right" }, { click_count: 2 }, { key: "shift" }]) await assert.rejects(click({ as_active: true, ...more }), /one plain left click.*Nothing was pressed/);
    await assert.rejects(click({ as_active: "yes" }), /true or false/);
    await assert.rejects(drag({ as_active: 1 }), /true or false/);
    assert.deepEqual(sent, []);
  });
});

test("a system without it refuses it with nothing sent, and its guide doesn't name it", async () => {
  await using({}, async ({ click, sent }) => {
    await assert.rejects(click({ as_active: true }), /on a Mac only\. Nothing was pressed/);
    assert.deepEqual(sent, []);
  }, { ready: (backend) => { backend.asActive = undefined; } });
  const guide = guideText({ host: "codex", confirmation: "" });
  assert.match(guide, /`\{ asActive: true \}`/);
  for (const system of ["windows", "linux"]) assert.doesNotMatch(forSystem(guide, system), /asActive/);
});

test("a place that gave no answer to an ordinary click is looked at anew for one as to the active app", async () => {
  await using((args) => ({ changed: false, ...(args.asActive ? { asActive: "behind" } : {}) }), async ({ click, sent }) => {
    await click();
    await click();
    await click({ as_active: true });
    assert.deepEqual(sent.map((one) => one.look), [true, false, true]);
  });
});

test("the Mac's helper is asked for it by a name of its own, which an older one doesn't know and answers with nothing pressed", async () => {
  const sent = [];
  let old = false;
  const mac = createMacosBackend({ client: { request: async (cmd) => {
    sent.push(cmd);
    if (old && cmd.endsWith("_as_active")) throw new SkyError("unknown_command", `Unknown command ${cmd}`);
    return { ok: true };
  } } });
  const app = { id: "a" };
  await mac.click({ app, x: 1, y: 2 });
  await mac.click({ app, x: 1, y: 2, asActive: true });
  await mac.drag({ app, fromX: 1, fromY: 2, toX: 3, toY: 4 });
  await mac.drag({ app, fromX: 1, fromY: 2, toX: 3, toY: 4, asActive: true });
  assert.deepEqual(sent, ["click", "click_as_active", "drag", "drag_as_active"]);
  old = true;
  await assert.rejects(mac.click({ app, x: 1, y: 2, asActive: true }), (error) => error.code === "as_active_unavailable" && /older than asActive\. Nothing was pressed/.test(error.message));
  assert.deepEqual(sent.slice(4), ["click_as_active"]);
});
