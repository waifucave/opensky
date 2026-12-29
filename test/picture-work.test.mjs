import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { createReplSession } from "../src/repl/session.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { Sky } from "../src/sky.mjs";

test("the worker keeps the place of automatic lists without sending the text back", async () => {
  const worker = new Worker(new URL("../src/repl/kernel-worker.mjs", import.meta.url), {
    execArgv: ["--experimental-vm-modules", "--disable-warning=ExperimentalWarning"],
  });
  try {
    const next = async (reply) => {
      const receive = once(worker, "message");
      worker.postMessage(reply);
      return (await receive)[0];
    };
    await next({ op: "init", host: "moss" });
    const text = "x".repeat(15000);
    let request = await next({ op: "eval", id: 1, code: 'const a = await cua.getApp("Notes"); nodeRepl.write((await a.getAXState()).length); await cua.screen.getState()' });
    for (const name of ["getApp", "app", "screen"]) {
      assert.equal(request.name, name);
      request = await next({ op: "host-result", id: request.id, ok: true, value: {
        value: name === "getApp" ? { appId: "Notes" } : text, emits: [{ type: "text", hostPart: request.id }],
      } });
    }
    assert.equal(request.text, "15000");
    assert.equal(request.emits.length, 3);
    assert.equal(request.emits.reduce((n, item) => n + (item.text?.length ?? 0), 0), 0);
  } finally { await worker.terminate(); }
});

test("automatic pictures send no pixels back to the host that supplied them", async () => {
  const worker = new Worker(new URL("../src/repl/kernel-worker.mjs", import.meta.url), {
    execArgv: ["--experimental-vm-modules", "--disable-warning=ExperimentalWarning"],
  });
  try {
    const next = async (reply) => {
      const receive = once(worker, "message");
      worker.postMessage(reply);
      return (await receive)[0];
    };
    assert.equal((await next({ op: "init", host: "moss" })).op, "ready");
    const app = await next({ op: "eval", id: 1, code: 'const a = await cua.getApp("Notes"); await a.getScreenshot(); await cua.screen.getScreenshot()' });
    const answer = (request, value, emits) => next({ op: "host-result", id: request.id, ok: true, value: { value, emits } });
    let request = await answer(app, { appId: "Notes" }, []);
    for (const name of ["app", "screen"]) {
      assert.equal(request.name, name);
      const image = { bytes: new Uint8Array(262144), mimeType: "image/png" };
      request = await answer(request, image, [{ type: "image", hostPart: request.id }]);
    }
    assert.equal(request.isError, false);
    assert.equal(request.output.length, 2);
    assert.equal(request.output.reduce((n, item) => n + (item.bytes?.length ?? 0), 0), 0);
    assert.equal(request.images.every((item) => Number.isInteger(item.hostPart)), true);
  } finally { await worker.terminate(); }
});

for (const platform of ["linux", "windows", "macos"]) {
  test(platform + " keeps originals, explicit edits and captions separate even on a script error", async () => {
    const backend = createMemoryBackend();
    backend.platform = platform;
    const session = await createReplSession(new Sky(backend), { host: "moss", askAccess: async () => "allow", accessOn: () => true });
    try {
      const result = await session.eval(`const a = await cua.getApp("Notes");
const shot = await a.getScreenshot();
shot[0] = 7;
nodeRepl.emitImage({ bytes: shot, mimeType: "image/png" });
await cua.screen.getScreenshot();
await a.getAXStateAndScreenshot();
await a.getScreenshot({emit:false});`);
      assert.equal(result.isError, false, result.text);
      assert.deepEqual(result.images.map((image) => image.bytes[0]), [137, 7, 137, 137]);
      assert.deepEqual(result.output.filter((item) => item.type === "image"), result.images);
      assert.match(result.emits.map((item) => item.text).join(""), /Points/);
      const failed = await session.eval('await a.getScreenshot(); throw new Error("done")');
      assert.equal(failed.isError, true);
      assert.equal(failed.output.find((item) => item.type === "image").bytes[0], 137);
    } finally { await session.close(); }
  });
}
