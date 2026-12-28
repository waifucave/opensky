import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { createDispatch } from "../src/cua.mjs";
import { Sky } from "../src/sky.mjs";

async function opened(platform) {
  const b = createMemoryBackend();
  b.platform = platform;
  const sky = new Sky(b);
  const cua = createDispatch(sky, { host: "moss" });
  const act = (method, payload) => cua.dispatch("app", { appId: "Notes", method, payload });
  await act("getAXState");
  const reads = [];
  for (const name of ["tree", "screenshot"]) {
    const read = b[name];
    b[name] = (...args) => { reads.push(name); return read(...args); };
  }
  return { b, act, reads, sky };
}

for (const platform of ["linux", "windows", "macos"]) {
  test(platform + " picture points follow the new window but numbers still name the listed one", async () => {
    const { b, act, reads } = await opened(platform);
    b.configure("Notes", { windowId: 99, window: { screenX: -600, screenY: 40, width: 580, height: 215 } });
    await act("getScreenshot");
    await act("click", { x: 550, y: 18 });
    assert.equal(b.events.at(-1).x, -50);
    await assert.rejects(act("click", { element_index: 2 }), /look again/i);
    assert.deepEqual(reads, ["screenshot"]);
    await act("getAXState");
    await act("click", { element_index: 2 });
    assert.equal(b.events.at(-1).x, -540);
  });

  test(platform + " combined read walks the list once and reports changes since the last visible list", async () => {
    const { b, act, reads } = await opened(platform);
    const { nodes } = b.snapshot("Notes");
    nodes[1].value = "new words";
    b.configure("Notes", { nodes });
    const result = await act("getAXStateAndScreenshot");
    assert.match(result.value.state, /new words/);
    assert.ok(result.value.screenshot.bytes.length);
    assert.deepEqual(reads, ["screenshot", "tree"]);
  });
}
