// A real Wayland session with Mousepad in it: apps are read and worked through accessibility; whatever needs the mouse, the keyboard or a
// picture says so in one line, and the person isn't asked for it. Runs where OPENSKY_WAYLAND=1 says there is such a session (desktop.yml).
import assert from "node:assert/strict";
import test from "node:test";
import { createLinuxBackend } from "../src/backends/linux.mjs";

test("Wayland: an app is read, its text written and its menu pressed in the background; the mouse, the keyboard and pictures say why not", { skip: process.env.OPENSKY_WAYLAND !== "1", timeout: 120000 }, async () => {
  const backend = createLinuxBackend();
  try {
    assert.equal((await backend.doctor()).wayland, true);
    const app = await backend.ensureApp("Mousepad");
    assert.equal(app.id, "org.xfce.mousepad");
    const read = async () => (await backend.tree(app)).nodes;
    const box = (nodes) => nodes.find((node) => node.role === "text" && node.states?.includes("editable"));
    const seen = await read();
    const first = box(seen);
    assert.ok(first, `its text field is in the list: ${seen.map((node) => `${node.role} "${node.name}" ${node.states.join(" ")}`).join("; ").slice(0, 3000)}`);
    await backend.setValue({ app, elementIndex: first.index, value: "written on Wayland" });
    assert.equal(backend.lastHow, "background");
    await backend.click({ app, elementIndex: box(await read()).index });
    await backend.typeText({ app, text: "typed " });
    assert.equal(backend.lastHow, "background");
    assert.match(JSON.stringify(box(await read())), /typed/);
    const menu = (await read()).find((node) => node.role === "menu" && /^Edit$/.test(node.name));
    assert.ok(menu, "its Edit menu is in the list");
    await backend.click({ app, elementIndex: menu.index });
    assert.equal(backend.lastHow, "background");

    const line = /can't use in a Wayland session\. An app's own buttons and text fields still work\.$/;
    await assert.rejects(backend.pressKey({ app, key: "ctrl+n" }), line);
    await assert.rejects(backend.screenInfo(), line);
    assert.match((await backend.screenshot({ app, path: "/dev/null" })).error, /^OpenSky takes no pictures in a Wayland session\./);
  } finally {
    await backend.close();
  }
});
