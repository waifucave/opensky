import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { calls } from "../src/call-context.mjs";
import { Sky } from "../src/sky.mjs";

function front() {
  const b = createMemoryBackend();
  b.configure("Notes", { isRunning: true });
  b.screen.front = "Notes";
  b.screen.displays[0].id = 10;
  b.screen.displays.push({ id: 20, x: -800, y: 0, width: 800, height: 600, scale: 2 });
  return { b, sky: new Sky(b) };
}

test("a late list cannot bring back a screen number after Stop", async () => {
  const { b, sky } = front();
  const call = { abort: new AbortController() };
  const tree = b.tree;
  b.tree = async (...args) => {
    const snapshot = await tree(...args);
    call.stopped = true;
    call.abort.abort();
    sky.resetSession();
    return snapshot;
  };
  await assert.rejects(calls.run(call, () => sky.screen_state()), { code: "stopped" });
  await assert.rejects(sky.screenAct("click", { target: 2 }), /getState/);
});

test("a new list during a wait invalidates an already planned screen number", async () => {
  const { sky, b } = front();
  await sky.screen_state();
  const act = await sky.screenAct("click", { target: 2 });
  const { nodes } = b.snapshot("Notes");
  nodes[2].name = "Cancel";
  b.configure("Notes", { nodes });
  await sky.screen_state();
  await assert.rejects(sky.screen_input(act), /again/);
  assert.equal(b.events.length, 0);
});
