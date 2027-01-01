import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { createDispatch } from "../src/cua.mjs";
import { Sky } from "../src/sky.mjs";

function notes(answer) {
  const backend = createMemoryBackend(), picture = backend.screenshot;
  backend.configure("Notes", { isRunning: true });
  backend.screenshot = async (args) => ({ ...await picture(args), ...answer });
  const { dispatch } = createDispatch(new Sky(backend), { elicit: async () => true });
  return (method, payload = {}) => dispatch("app", { appId: "Notes", method, payload });
}
const words = ({ emits }) => emits.filter((one) => one.type === "text").map((one) => one.text).join("");

test("a picture of a window that isn't shown says that it may be old, before the picture and to the script", async () => {
  for (const [old, why] of [["minimized", "the window is minimised"], ["hidden", "the app is hidden"], ["elsewhere", "the window is not on the screen"],
    ["covered", "other windows cover all of it, and the app doesn't draw then"]]) {
    const app = notes({ old });
    await app("getAXState");
    for (const method of ["getScreenshot", "getAXStateAndScreenshot"]) {
      const shot = await app(method), image = shot.value.screenshot ?? shot.value;
      assert.match(words(shot), new RegExp(`This picture may be old: ${why}\\. It shows what the window drew last; its list of elements is up to date\\.\n$`));
      assert.equal(shot.emits.at(-1).type, "image");
      assert.equal("note" in shot.emits.at(-1), false);
      assert.match(image.note, /may be old/);
      const kept = await app(method, { emit: false });
      assert.deepEqual([kept.emits.length, /may be old/.test(words(kept))], [1, true]);
    }
  }
});

test("a picture of a window that is shown says nothing of its age", async () => {
  const app = notes({});
  await app("getAXState");
  const shot = await app("getScreenshot");
  assert.deepEqual([shot.emits.map((one) => one.type), "note" in shot.value], [["image"], false]);
  assert.deepEqual((await app("getScreenshot", { emit: false })).emits, []);
});

test("where macOS gives no picture, the app's picture fails with the reason", async () => {
  const error = "The app is hidden, and macOS gives no picture of it until it is shown again. Its elements can still be read.";
  const app = notes({ error, fileWritten: false });
  await app("getAXState");
  await assert.rejects(app("getScreenshot"), (got) => got.message.includes(error));
});
