import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { createDesktopBackend } from "../src/backends/desktop.mjs";
import { createMacosBackend } from "../src/backends/macos.mjs";
import { Sky } from "../src/sky.mjs";
import { createDispatch } from "../src/cua.mjs";

const app = "Notes";
const click = (sky) => sky.click({app, x:60, y:182, click_count: 2});
const drag = (sky) => sky.drag({app, from_x:60, from_y:182, to_x:100, to_y:192});
const scroll = (sky) => sky.scroll({app, x:60, y:182, direction:"down"});
const numbered = (sky) => sky.click({app, element_index:2});
const acts = (b) => b.events.filter((e) => ["click", "drag", "scroll"].includes(e.type));

async function read(capture = true) {
  const b = createMemoryBackend();
  const sky = new Sky(b);
  b.configure(app, { windowId: 31 });
  const result = await sky.get_app_state({app, capture});
  void result.text;
  const window = b.snapshot(app).window;
  return { sky, b, window };
}

for (const capture of [false, true]) {
  test("attached points follow the window from a " + (capture ? "picture" : "list") + " across displays", async () => {
    const {sky,b,window} = await read(capture);
    b.configure(app, {window: {...window, screenX:-410, screenY:-10}});
    for (const act of [click, drag, scroll, numbered]) await act(sky);
    assert.deepEqual(acts(b).map((e) => [e.x ?? e.fromX, e.y ?? e.fromY]), Array(4).fill([-350,172]));
    assert.deepEqual([acts(b)[1].toX,acts(b)[1].toY],[-310,182]);
    assert.equal(b.snapshot(app).focusedIndex, 2);
    assert.equal(acts(b)[0].count, 2);
  });
}

test("a replacement, resize, sheet, minimized window or quit refuses every old point before input", async () => {
  for (const change of [{windowId: 32}, {pid: 401}, {sheetId: 5}, {minimized: true}, {isRunning:false}, {width: 330}, {height:199}, {windowId:null}]) {
    const {sky,b,window} = await read();
    b.configure(app, change.width || change.height ? {window:{...window,...change}} : change);
    const count = b.events.length;
    for (const act of [click, drag, scroll, numbered]) {
      await assert.rejects(act(sky), (e) => /look again/i.test(e.message) && !e.message.includes("\n"), JSON.stringify(change));
    }
    assert.equal(b.events.length, count);
    if (change.minimized) assert.equal(b.snapshot(app).minimized, true);
  }
});

test("recheck the same window on a retry while the person was at work", async () => {
  const {sky,b} = await read();
  b.screen.front = app;
  b.screen.personActive = 1;
  sky.sleep = async () => b.configure(app, {windowId: 88});
  await assert.rejects(click(sky), /look again/i);
  assert.deepEqual(acts(b), []);
});

test("a fresh picture has its own bounds and does not reassign the previous list's numbers", async () => {
  const {sky,b,window} = await read(false);
  b.platform = "macos";
  b.configure(app, {windowId: 32, window: {...window, width: 580, screenX: -600}});
  await sky.captureFresh(app);
  await sky.click({app,x:550,y:18});
  assert.equal(acts(b).at(-1).x, -50);
  await assert.rejects(numbered(sky), /look again/i);
  await sky.get_app_state({app,capture:false});
  await numbered(sky);
  assert.equal(acts(b).at(-1).x,-540);
});

test("each desktop transport carries the observed window through every pointer request", async () => {
  const windowRef = {id: 31, pid: 400, screenX:100, screenY:80, width:320, height:200};
  const requests = [];
  const client = {request: async (cmd,params) => { requests.push([cmd,params.windowRef]); return {}; }};
  const desktop = createDesktopBackend({platform:"linux", client, combo: () => ""});
  const mac = createMacosBackend({ client, exists: () => false, env: {} });
  for (const backend of [desktop,mac]) {
    for (const method of ["click","drag","scroll"]) {
      await backend[method]({app:{id:"notes"},windowRef});
      assert.deepEqual(requests.at(-1), [method,windowRef]);
    }
  }
});

test("a combined read refuses a list from a different window than its picture", async () => {
  const {sky,b} = await read(false);
  b.platform = "macos";
  const capture = b.screenshot;
  b.screenshot = async (args) => {
    const image = await capture(args);
    b.configure(app,{windowId: 99});
    return image;
  };
  const cua = createDispatch(sky, {host:"moss"});
  await assert.rejects(cua.dispatch("app", {appId:app, method:"getAXStateAndScreenshot"}), /look again/i);
});

test("Linux translates the recorded frame only once and rejects changed identity or size", { skip: process.platform === "win32" }, () => {
  execFileSync("python3", ["test/fixtures/window-points.py"]);
});

test("a staged picture from the wrong process never reaches the caller or replaces a good point map", async () => {
  const {sky,b} = await read(false);
  b.platform = "macos";
  const capture = b.screenshot;
  b.screenshot = async (args) => {
    const image = await capture(args);
    image.windowRef.pid++;
    return image;
  };
  const cua = createDispatch(sky, {host:"moss"});
  await assert.rejects(cua.dispatch("app", {appId:app, method:"getScreenshot"}), /look again/i);
  await click(sky);
  assert.equal(acts(b).length,1);
});
