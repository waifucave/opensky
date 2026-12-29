import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { calls } from "../src/call-context.mjs";
import { createDispatch } from "../src/cua.mjs";
import { Sky } from "../src/sky.mjs";

async function loading(cost = 0) {
  const b = createMemoryBackend();
  let time = 0;
  const events = [];
  b.isLoading = async () => { events.push(["check", time]); time += cost; return true; };
  const sky = new Sky(b, {
    now: () => time,
    sleep: async (ms) => { events.push(["sleep", ms]); time += ms; },
  });
  const read = () => sky.get_app_state({ app: "Notes", capture: false });
  const click = () => sky.click({ app: "Notes", element_index: 2 });
  await read();
  await click();
  return { b, sky, read, click, events, elapsed: () => time };
}

test("a persistent spinner gets one bounded wait per act, also with a slow first check", async () => {
  for (const cost of [0, 170, 450]) {
    const { read, click, elapsed, events } = await loading(cost);
    await read();
    assert.equal(elapsed(), Math.max(cost, 400));
    const first = events.length;
    await read();
    assert.equal(events.length, first);
    await click();
    await read();
    assert.equal(events.length, 2 * first);
  }
});

test("a combined read waits once, before the picture and its list", async () => {
  for (const platform of ["linux", "windows", "macos"]) {
    const { sky, b, events } = await loading();
    b.platform = platform;
    b.isLoading = async () => { events.push("check"); return false; };
    for (const name of ["tree", "screenshot"]) {
      const read = b[name];
      b[name] = (...args) => { events.push(name); return read(...args); };
    }
    const cua = createDispatch(sky, { host: "moss" });
    await cua.dispatch("app", { appId: "Notes", method: "getAXStateAndScreenshot" });
    assert.deepEqual(events, ["check", "screenshot", "tree"], platform);
  }
});

test("Stop during the loading check leaves the rest of the read unsent", async () => {
  const { sky, b, read, events } = await loading();
  const call = { abort: new AbortController() };
  b.isLoading = async () => { call.stopped = true; call.abort.abort(); return true; };
  b.tree = async () => { events.push("tree"); return b.snapshot("Notes"); };
  await assert.rejects(calls.run(call, read), { code: "stopped" });
  assert.deepEqual(events, []);
});
