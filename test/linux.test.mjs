import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createLinuxBackend } from "../src/backends/linux.mjs";
import { pngSize } from "../src/png.mjs";
import { Sky } from "../src/sky.mjs";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drivers/linux/fixture.py");

test("linux driver drives the GTK fixture", { timeout: 60000 }, async (t) => {
  if (!process.env.DISPLAY) {
    console.log("SKIPPED: linux driver test, DISPLAY is not set");
    t.skip("DISPLAY is not set");
    return;
  }
  const backend = createLinuxBackend();
  const sky = new Sky(backend, { sleep: async () => {}, now: () => Date.now() });
  try {
    const doctor = await backend.doctor();
    assert.equal(doctor.platform, "linux");
    if (!doctor.atspi) {
      console.log("SKIPPED: linux driver test, AT-SPI is not available");
      t.skip("AT-SPI is not available");
      return;
    }
    const state = await sky.get_app_state({ app: fixture });
    assert.match(state.text, /Body|OpenSky Fixture|entry/i);
    const bytes = await readFile(new URL(state.screenshot.url));
    const size = pngSize(bytes);
    assert.ok(size.width >= 2 && size.height >= 2);
    const snapshot = await backend.tree({ id: state.app });
    const node = snapshot.nodes.find((item) => item.name === "Body");
    if (node) {
      await sky.set_value({ app: state.app, element_index: node.index, value: "alpha beta alpha" });
      await sky.select_text({ app: state.app, element_index: node.index, text: "beta" });
      await assert.rejects(
        () => sky.select_text({ app: state.app, element_index: node.index, text: "alpha" }),
        (error) => error.code === "ambiguous_match",
      );
    }
    await assert.rejects(
      () => sky.click({ app: state.app, x: -1, y: 10 }),
      (error) => error.code === "out_of_bounds",
    );
    await sky.type_text({ app: state.app, text: "ñ\n" });
    const before = await backend.clipboardGet();
    await sky.paste({ app: state.app, text: "opensky-paste", format: "text" });
    const after = await backend.clipboardGet();
    assert.equal(after.text, before.text);
  } finally {
    await backend.close?.();
    await new Promise((resolve) => {
      const child = spawn("pkill", ["-f", "drivers/linux/fixture.py"]);
      child.on("exit", () => resolve());
      child.on("error", () => resolve());
    });
  }
});
