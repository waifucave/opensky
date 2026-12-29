import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { SkyError } from "../src/errors.mjs";
import { Sky } from "../src/sky.mjs";

function notes() {
  const backend = createMemoryBackend();
  backend.configure("Notes", { isRunning: true });
  backend.screen.front = "Notes";
  return { backend, sky: new Sky(backend, { sleep: async () => {} }), paste: { app: "Notes", text: "from the script", format: "text" } };
}
const copied = async (backend) => (await backend.clipboardGet()).text;

test("what the person copies while a paste goes on stays on their clipboard", async () => {
  const { backend, sky, paste } = notes();
  const press = backend.pressKey;
  backend.pressKey = async (args) => { await press(args); await backend.clipboardSet({ text: "copied meanwhile" }); };
  assert.equal(await sky.paste(paste), undefined);
  assert.equal(await copied(backend), "copied meanwhile");
  assert.equal(sky.clipboardDirty, null);
});

test("a copy that couldn't be put back at once is put back at the end of the call, but not over a newer one, and the script is told", async () => {
  for (const newer of [null, "copied since"]) {
    const { backend, sky, paste } = notes();
    const set = backend.clipboardSet;
    backend.clipboardSet = async (data) => { if (data.over != null) throw new SkyError("driver_unavailable", "gone"); return set(data); };
    const done = await sky.paste(paste);
    assert.match(done.notes.join(), /could not be put back on their clipboard/);
    assert.equal(await copied(backend), "from the script");
    if (newer) await set({ text: newer });
    backend.clipboardSet = set;
    await sky.turnEnded();
    assert.equal(await copied(backend), newer ?? "original-clipboard");
    assert.equal(sky.clipboardDirty, null);
  }
});

test("a paste the app wasn't seen to take is said to be unsure; one it was seen to take is not", async () => {
  for (const [done, says] of [[{ how: "foreground", taken: true }, undefined], [{ how: "foreground", taken: false }, /may not have been pasted/], [{ how: "background" }, undefined], [{ how: "background", taken: false }, /may not have been pasted/]]) {
    const { backend, sky, paste } = notes();
    backend.pressKey = async (args) => { assert.equal(args.paste, true); return done; };
    const result = await sky.paste(paste);
    if (says) assert.match(result.notes.join(), says); else assert.equal(result, undefined);
    const input = backend.screenInput;
    backend.screenInput = async (act) => { assert.equal(act.paste, true); await input(act); return done; };
    const screen = await sky.screen_input(await sky.screenAct("paste", { text: "from the script", format: "text" }));
    assert.equal(Boolean(screen?.notes), done.taken !== true);
    assert.equal(await copied(backend), "original-clipboard");
  }
});

test("where the driver went with the person's copy, the failure says so too", async () => {
  const { backend, sky, paste } = notes();
  const set = backend.clipboardSet;
  // The next driver has only the text.
  backend.clipboardSet = async (data) => { await set(data); return { put: data.over == null ? "whole" : "part" }; };
  backend.pressKey = async () => { throw new SkyError("driver_exited", "The driver ended."); };
  await assert.rejects(sky.paste(paste), (error) => error.code === "driver_exited" && /^The driver ended\. Of what the person had copied before, only a part could be put back/.test(error.message));
  assert.equal(await copied(backend), "original-clipboard");
});

test("a paste whose text couldn't be put on the clipboard says only that", async () => {
  const { backend, sky, paste } = notes();
  backend.clipboardSet = async () => { throw new SkyError("clipboard_unavailable", "Another app holds the clipboard"); };
  await assert.rejects(sky.paste(paste), { code: "clipboard_unavailable", message: "Another app holds the clipboard" });
  assert.equal(await copied(backend), "original-clipboard");
});

test("where the same words were copied anew, the script is told that the earlier copy stayed away", async () => {
  const { backend, sky, paste } = notes();
  const set = backend.clipboardSet;
  backend.clipboardSet = async (data) => (data.over == null ? set(data) : { put: "left" });
  assert.match((await sky.paste(paste)).notes.join(), /was not put back on their clipboard: the same words were copied there again meanwhile/);
});

test("while an earlier copy of the person's can't be put back, another paste is refused instead of losing it", async () => {
  const { backend, sky, paste } = notes();
  const set = backend.clipboardSet;
  backend.clipboardSet = async (data) => { if (data.over != null) throw new SkyError("driver_unavailable", "gone"); return set(data); };
  await sky.paste(paste);
  await assert.rejects(sky.paste({ ...paste, text: "a second one" }), (error) => error.code === "clipboard_unavailable" && /another paste would lose it\. Nothing was pasted\./.test(error.message));
  backend.clipboardSet = set;
  await sky.turnEnded();
  assert.equal(await copied(backend), "original-clipboard");
  assert.equal(await sky.paste(paste), undefined);
});
