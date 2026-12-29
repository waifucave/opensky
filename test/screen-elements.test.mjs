import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { createDesktopBackend } from "../src/backends/desktop.mjs";
import { createMacosBackend } from "../src/backends/macos.mjs";
import { Sky } from "../src/sky.mjs";

async function listed() {
  const backend = createMemoryBackend();
  backend.configure("Notes", { isRunning: true });
  backend.screen.front = "Notes";
  const sky = new Sky(backend);
  const state = await sky.screen_state();
  assert.match(state.text, /2 button Save/);
  return { backend, sky, ...backend.snapshot("Notes") };
}

for (const [method, payload] of [
  ["click", { target: 2 }],
  ["move", { target: 2 }],
  ["scroll", { target: 2, direction: "down" }],
  ["drag", { from: 2, to: [550, 265] }],
  ["drag", { from: [550, 265], to: 2 }],
]) {
  test("screen " + method + " keeps the listed window at the numbered " + (payload.to === 2 ? "end" : "start"), async () => {
    const { sky, backend, window } = await listed();
    const act = await sky.screenAct(method, payload);
    // The app still covers the old point, but its Body is now where Save was.
    backend.configure("Notes", { window: { ...window, screenY: window.screenY + 50 } });
    await assert.rejects(sky.screen_input(act), { code: "window_changed" });
    assert.equal(backend.events.length, 0);
    await sky.screen_state();
    await sky.screen_input(await sky.screenAct(method, payload));
    assert.equal(backend.events.length, 1);
    assert.equal(payload.to === 2 ? backend.events[0].toY : backend.events[0].y, 312);
  });
}

test("a replacement during the person's pause also invalidates a screen number", async () => {
  const { sky, backend } = await listed();
  backend.screen.personActive = 1;
  sky.sleep = async () => backend.configure("Notes", { windowId: 99 });
  await assert.rejects(sky.screen_input(await sky.screenAct("click", { target: 2 })), { code: "window_changed" });
  assert.equal(backend.events.length, 0);
});

test("only numbered screen acts take the window reference to the driver", async () => {
  const { sky, windowRef } = await listed();
  const client = { request: async (cmd, params) => { assert.equal(cmd, "screen_input"); return params; } };
  for (const backend of [createMacosBackend({ client }), createDesktopBackend({ platform: "linux", client })]) {
    const act = await sky.screenAct("drag", { from: [600, 300], to: 2 });
    assert.deepEqual((await backend.screenInput(act)).windowRef, windowRef);
    assert.equal((await backend.screenInput(await sky.screenAct("click", { target: [160, 262] }))).windowRef, undefined);
  }
});
