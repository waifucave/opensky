import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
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

test("another window that closes during the search doesn't hide the app's own window", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opensky-xdotool-"));
  try {
    // As xdotool does it: the first search meets a window that is just gone, the next one is whole. A program without a window is asked for once.
    await writeFile(path.join(dir, "xdotool"), `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$*" in
  *"--pid 41") if [ ! -e "${dir}/met" ]; then : > "${dir}/met"; echo "X Error of failed request:  BadWindow (invalid Window parameter)" >&2; exit 1; fi; echo 25165827;;
  *) exit 1;;
esac
`, { mode: 0o755 });
    const driver = path.join(path.dirname(fixture), "driver.py");
    const code = "import importlib.util, json, sys; spec = importlib.util.spec_from_file_location('driver', sys.argv[1]); driver = importlib.util.module_from_spec(spec); spec.loader.exec_module(driver); print(json.dumps([driver.windows_of(41), driver.windows_of(42)]))";
    const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, DISPLAY: ":77", PYTHONDONTWRITEBYTECODE: "1" };
    const done = spawnSync("python3", ["-c", code, driver], { encoding: "utf8", env, timeout: 30000 });
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual(JSON.parse(done.stdout.trim().split("\n").at(-1)), [["25165827"], []]);
    assert.equal((await readFile(path.join(dir, "calls"), "utf8")).trim().split("\n").length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
