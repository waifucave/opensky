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

test("what the person had copied comes back whole after a paste: a picture, files, and a text as before", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opensky-xclip-"));
  try {
    // A clipboard in a folder: one file for each form of what was copied, which a new thing takes the place of.
    await writeFile(path.join(dir, "xclip"), `#!/bin/sh
board="${dir}/board"; kind=STRING; out=
while [ $# -gt 0 ]; do case "$1" in -t) kind=$2; shift;; -o) out=1;; esac; shift; done
name=$(echo "$kind" | tr / _)
if [ "$kind" = TARGETS ]; then ls "$board" | tr _ / | sed 's|UTF8/STRING|UTF8_STRING|'; exit 0; fi
if [ -n "$out" ]; then [ "$kind" = STRING ] && name=UTF8_STRING; [ -e "$board/$name" ] || exit 1; cat "$board/$name"; exit 0; fi
rm -rf "$board"; mkdir "$board"; cat > "$board/$name"
`, { mode: 0o755 });
    const code = `
import json, os, runpy, shutil, sys
driver = runpy.run_path(sys.argv[1])["handle"].__globals__
board = os.path.join(sys.argv[2], "board")
said = []
for copied in ({"image_png": b"\\x89PNG\\r\\n\\x00\\xff", "text_html": b"<img>"}, {"x-special_gnome-copied-files": b"copy\\nfile:///a b", "UTF8_STRING": b"/a b"}, {"UTF8_STRING": "\\u82b1 kept".encode()}, {}):
    shutil.rmtree(board, ignore_errors=True)
    os.mkdir(board)
    for name, data in copied.items():
        open(os.path.join(board, name), "wb").write(data)
    saved = driver["clipboard_get"]()
    driver["clipboard_set"]({"text": "from the script", "format": "text"})
    during = driver["clipboard_text"]()
    put = [driver["clipboard_set"]({**json.loads(json.dumps(saved)), "over": "from the script"}) for _ in range(1)]
    said.append([during, put[0], {name: open(os.path.join(board, name), "rb").read().hex() for name in os.listdir(board)}])
# Something copied meanwhile stays; and a driver that no longer has it puts the text back.
saved = driver["clipboard_get"]()
driver["clipboard_set"]({"text": "from the script", "format": "text"})
open(os.path.join(board, "UTF8_STRING"), "wb").write(b"newer")
said.append([driver["clipboard_set"]({**saved, "over": "from the script"}), driver["clipboard_text"]()])
# Another one's kept copy isn't let go of with that.
driver["clipboard_get"]()
driver["clipboard_set"]({"text": "from the script", "format": "text"})
open(os.path.join(board, "UTF8_STRING"), "wb").write(b"newer")
said.append([driver["clipboard_set"]({"kept": 1, "over": "from the script"}), driver["kept"]["forms"] is not None])
# What can't be read in time is not taken for nothing.
form = driver["clipboard_form"]
driver["clipboard_form"], driver["time"].monotonic = lambda *_: None, iter([0, 1, 6, 7, 8, 9, 10]).__next__
try:
    driver["clipboard_get"]()
except driver["DriverError"] as exc:
    said.append([exc.error["code"], exc.error["message"]])
driver["clipboard_form"] = form
# A form that can't be put back is still held, for another try.
driver["kept"].update(ours=None)
open(os.path.join(board, "UTF8_STRING"), "wb").write(b"copied")
saved = driver["clipboard_get"]()
driver["clipboard_set"]({"text": "from the script", "format": "text"})
os.rename(os.path.join(sys.argv[2], "xclip"), os.path.join(sys.argv[2], "kept-xclip"))
open(os.path.join(sys.argv[2], "xclip"), "w").write("#!/bin/sh\\nfor a; do [ $a = -o ] && exec " + os.path.join(sys.argv[2], "kept-xclip") + ' "$@"; done\\ncat > /dev/null; exit 1\\n')
os.chmod(os.path.join(sys.argv[2], "xclip"), 0o755)
try:
    driver["clipboard_set"]({**saved, "over": "from the script"})
except driver["DriverError"] as exc:
    said.append(exc.error["code"])
os.rename(os.path.join(sys.argv[2], "kept-xclip"), os.path.join(sys.argv[2], "xclip"))
said.append([driver["clipboard_set"]({**saved, "over": "from the script"}), driver["clipboard_text"]()])
open(os.path.join(board, "UTF8_STRING"), "wb").write(b"newer")
driver["kept"].update(ours=None)
said.append([driver["clipboard_set"]({"kept": 1, "text": "its text", "rich": True, "over": "newer"}), driver["clipboard_text"]()])
print(json.dumps(said))
`;
    const done = spawnSync("python3", ["-c", code, path.join(path.dirname(fixture), "driver.py"), dir], { encoding: "utf8", timeout: 30000, env: { ...process.env, DISPLAY: "", PATH: `${dir}${path.delimiter}${process.env.PATH}`, PYTHONDONTWRITEBYTECODE: "1" } });
    assert.equal(done.status, 0, done.stderr);
    const hex = (text) => Buffer.from(text).toString("hex");
    assert.deepEqual(JSON.parse(done.stdout), [
      // Without a desktop's toolkit one form can be put back, and that is said.
      ["from the script", "part", { image_png: "89504e470d0a00ff" }],
      ["from the script", "part", { "x-special_gnome-copied-files": hex("copy\nfile:///a b") }],
      ["from the script", "whole", { UTF8_STRING: hex("花 kept") }],
      ["from the script", "whole", { UTF8_STRING: "" }],
      ["newer", "newer"],
      ["newer", true],
      ["clipboard_unavailable", "What the person has copied can't be read now, and a paste would lose it. Nothing was pasted; type the text instead."],
      "clipboard_unavailable",
      ["whole", "copied"],
      ["part", "its text"],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Linux: what was copied comes back in each of its forms after a paste, and not over a newer copy", { skip: process.platform !== "linux" || !process.env.DISPLAY }, async () => {
  const code = `
import json, runpy, subprocess, sys
driver = runpy.run_path(sys.argv[1])["handle"].__globals__
read = lambda kind: driver["clipboard_form"](kind)
copied = {"text/html": b"<b>kept</b>", "UTF8_STRING": "kept \u82b1".encode(), "text/uri-list": b"file:///a%20b", 'application/x-own; name="a b"': bytes(range(256)) * 2000}
said = [driver["own_clipboard"](copied)]
saved = driver["clipboard_get"]()
said.append(driver["clipboard_set"]({"text": "from the script", "html": "<i>from</i>", "format": "html"}))
said.append([read("UTF8_STRING").decode(), read("text/html").decode()])
said.append(driver["clipboard_set"]({**json.loads(json.dumps(saved)), "over": "from the script"}))
said.append({kind: read(kind) == data for kind, data in copied.items()})
saved = driver["clipboard_get"]()
driver["clipboard_set"]({"text": "from the script", "format": "text"})
subprocess.run(["xclip", "-selection", "clipboard"], input=b"newer", stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
said.append([driver["clipboard_set"]({**saved, "over": "from the script"}), driver["clipboard_text"]()])
print(json.dumps(said))
`;
  const done = spawnSync("python3", ["-c", code, path.join(path.dirname(fixture), "driver.py")], { encoding: "utf8", timeout: 60000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(JSON.parse(done.stdout), [
    true, "whole", ["from the script", "<i>from</i>"], "whole",
    { "text/html": true, UTF8_STRING: true, "text/uri-list": true, 'application/x-own; name="a b"': true },
    ["newer", "newer"],
  ]);
});
