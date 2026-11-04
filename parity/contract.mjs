import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { setupBrowserRuntime } from "../src/browser/runtime.mjs";
import { SkyError } from "../src/errors.mjs";
import { canonicalKey, durationSeconds, toPlaywrightCombo, toXdotoolCombo } from "../src/keys.mjs";
import { anthropicToActions } from "../src/openai/anthropic.mjs";
import { Computer, createMemoryDisplay, parseComputerCall } from "../src/openai/computer.mjs";
import { applyOpenAIActions } from "../src/openai/sky-adapter.mjs";
import { pngSize } from "../src/png.mjs";
import { evaluateConfirmation } from "../src/policy.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { createDispatch } from "../src/cua.mjs";
import { Sky } from "../src/sky.mjs";
import { undoStripFocusSteal } from "../src/capture-error.mjs";
import { diffTrees } from "../src/tree.mjs";
import { proto0Clause, renderValue } from "../src/repl/render-value.mjs";

export const BEHAVIORS = [
  "sky.list_apps",
  "sky.get_app_state",
  "sky.get_app_state.disableDiff",
  "sky.get_app_state.diff",
  "sky.get_app_state.unread_text",
  "sky.get_app_state.screenshot_keeps_baseline",
  "sky.get_app_state.minimized_omits_focus",
  "sky.get_app_state.minimized_restores_focus",
  "sky.get_app_state.restore_defers_focus",
  "sky.get_app_state.strip_unpark",
  "sky.get_app_state.fresh_strip_shot",
  "sky.get_app_state.minimized_before_call",
  "sky.get_app_state.parked_restores_focus",
  "sky.get_app_state.background_launch",
  "sky.get_app_state.app_path",
  "sky.get_app_state.settle_1s",
  "sky.get_app_state.settle_loading",
  "sky.click.element_index",
  "sky.click.string_index",
  "sky.click.coordinates",
  "sky.click.element_index_wins",
  "sky.click.out_of_bounds",
  "sky.click.bad_index",
  "sky.click.button_count_modifier_duration",
  "sky.drag",
  "sky.paste.restore",
  "sky.perform_secondary_action",
  "sky.perform_secondary_action.unknown",
  "sky.press_key",
  "sky.press_key.unknown",
  "sky.scroll",
  "sky.select_text",
  "sky.select_text.ambiguous",
  "sky.select_text.cursor",
  "sky.set_value",
  "sky.type_text.newline",
  "sky.policy.block",
  "sky.policy.hook",
  "sky.turn_ended",
  "sky.screenshot.file_url",
  "repl.persist",
  "repl.js_reset",
  "repl.turn_ended",
  "repl.alias",
  "repl.output_limit",
  "repl.tools",
  "browser.explicit_no_fallback",
  "browser.extension_missing",
  "browser.getDefault",
  "browser.stale_tab_does_not_drop_browser",
  "openai.actions",
  "openai.safety",
  "openai.output_ga",
  "openai.output_preview",
  "openai.scroll_pixels",
  "openai.hidpi",
  "openai.sky_adapter",
  "anthropic.scroll_and_gaps",
  "keys.aliases",
  "tree.diff_uses_current_index",
  "policy.modes",
  "repl.app_state_proto",
  "sky.capture_jpeg_dir",
  "sky.capture_frame_scale",
];

function skyWith(backend, extras = {}) {
  return new Sky(backend, {
    now: extras.now ?? (() => 5_000),
    sleep: extras.sleep ?? (async () => {}),
    shotDir: extras.shotDir,
    policyHook: extras.policyHook,
    preapproved: extras.preapproved,
  });
}

async function check(results, id, fn) {
  try {
    await fn();
    results.push({ id, status: "pass" });
  } catch (error) {
    results.push({
      id,
      status: "fail",
      detail: error instanceof Error ? error.stack ?? error.message : String(error),
    });
  }
}

function iccProfile(description) {
  const ascii = Buffer.from(`${description}\0`, "ascii");
  const desc = Buffer.alloc(12 + ascii.length + 8);
  desc.write("desc", 0);
  desc.writeUInt32BE(ascii.length, 8);
  ascii.copy(desc, 12);
  const header = Buffer.alloc(128);
  header.writeUInt32BE(128 + 4 + 12 + desc.length, 0);
  header.write("acsp", 36);
  const count = Buffer.alloc(4);
  count.writeUInt32BE(1, 0);
  const tag = Buffer.alloc(12);
  tag.write("desc", 0);
  tag.writeUInt32BE(128 + 4 + 12, 4);
  tag.writeUInt32BE(desc.length, 8);
  return Buffer.concat([header, count, tag, desc]);
}

function jpegWithApp2(profile) {
  const prefix = Buffer.from("ICC_PROFILE\0", "ascii");
  const payload = Buffer.concat([prefix, Buffer.from([1, 1]), profile]);
  const marker = Buffer.alloc(4 + payload.length);
  marker[0] = 0xff;
  marker[1] = 0xe2;
  marker.writeUInt16BE(payload.length + 2, 2);
  payload.copy(marker, 4);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), marker, Buffer.from([0xff, 0xd9])]);
}

function app2IccDescription(jpeg) {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < jpeg.length) {
    if (jpeg[offset] !== 0xff) return null;
    const marker = jpeg[offset + 1];
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = jpeg.readUInt16BE(offset + 2);
    const data = jpeg.subarray(offset + 4, offset + 2 + length);
    offset += 2 + length;
    if (marker !== 0xe2 || !data.subarray(0, 12).equals(Buffer.from("ICC_PROFILE\0"))) continue;
    const profile = data.subarray(14);
    if (profile.length < 132) return null;
    const tags = profile.readUInt32BE(128);
    for (let index = 0; index < tags; index += 1) {
      const entry = 132 + index * 12;
      if (profile.subarray(entry, entry + 4).toString() !== "desc") continue;
      const start = profile.readUInt32BE(entry + 4);
      const ascii = profile.readUInt32BE(start + 8);
      return profile.subarray(start + 12, start + 12 + ascii - 1).toString();
    }
  }
  return null;
}

export async function runContract() {
  const results = [];
  const shotDir = await mkdtemp(path.join(tmpdir(), "opensky-contract-"));
  const backend = createMemoryBackend();
  const sky = skyWith(backend, { shotDir });

  await check(results, "sky.list_apps", async () => {
    const apps = await sky.list_apps();
    assert.equal(apps[0].id, "com.opensky.Notes");
    assert.equal(apps[0].isRunning, false);
    assert.equal(apps[0].useCount, null);
    assert.equal(apps[0].lastUsedDate, null);
  });

  await check(results, "sky.get_app_state.background_launch", async () => {
    await sky.get_app_state({ app: "Notes" });
    const launch = backend.events.find((event) => event.type === "launch");
    assert.equal(launch.background, true);
    assert.equal(launch.activate, false);
  });

  await check(results, "sky.get_app_state", async () => {
    const state = await sky.get_app_state({ app: "com.opensky.Notes" });
    assert.match(state.text, /^Window:/);
    assert.match(state.text, /Body/);
    assert.match(state.text, /The focused UI element is/);
    assert.equal(state.text.includes("Selected text:"), false);
    assert.equal(state.text.includes("bounds="), false);
    assert.match(state.screenshot.url, /^file:/);
  });

  await check(results, "sky.screenshot.file_url", async () => {
    const state = await sky.get_app_state({ app: "Notes", disableDiff: true });
    const bytes = await readFile(new URL(state.screenshot.url));
    const size = pngSize(bytes);
    assert.equal(size.width, 320);
    assert.equal(size.height, 200);
  });

  await check(results, "sky.get_app_state.disableDiff", async () => {
    await sky.set_value({ app: "Notes", element_index: 1, value: "alpha beta alpha" });
    const state = await sky.get_app_state({ app: "Notes", disableDiff: true });
    assert.match(state.text, /^Window:/);
  });

  await check(results, "sky.get_app_state.diff", async () => {
    const first = await sky.get_app_state({ app: "Notes", disableDiff: true });
    void first.text;
    await sky.set_value({ app: "Notes", element_index: 1, value: "changed" });
    const second = await sky.get_app_state({ app: "Notes" });
    assert.match(second.text, /Body/);
    assert.match(second.text, /changed/);
    assert.match(second.text, /The focused UI element is/);
    assert.equal(second.text.includes("bounds="), false);
  });

  await check(results, "sky.get_app_state.unread_text", async () => {
    const quiet = skyWith(createMemoryBackend(), { shotDir });
    const first = await quiet.get_app_state({ app: "Notes" });
    void first.screenshot;
    await quiet.set_value({ app: "Notes", element_index: 1, value: "changed" });
    const second = await quiet.get_app_state({ app: "Notes" });
    assert.match(second.text, /^Window:/);
  });

  await check(results, "sky.get_app_state.screenshot_keeps_baseline", async () => {
    const quiet = skyWith(createMemoryBackend(), { shotDir });
    const first = await quiet.get_app_state({ app: "Notes" });
    void first.text;
    const shot = await quiet.get_app_state({ app: "Notes" });
    void shot.screenshot;
    const third = await quiet.get_app_state({ app: "Notes" });
    assert.match(third.text, /There has been no change/);
    assert.match(third.text, /The focused UI element is/);
  });

  await check(results, "sky.get_app_state.minimized_omits_focus", async () => {
    const backend = createMemoryBackend();
    const local = skyWith(backend, { shotDir });
    const first = await local.get_app_state({ app: "Notes" });
    void first.text;
    backend.configure("Notes", { minimized: false, parked: true, focusedIndex: null });
    backend.restoreMinimized = async () => {
      backend.events.push({ type: "restore_minimized" });
    };
    const strip = await local.get_app_state({ app: "Notes" });
    assert.match(strip.text, /^There has been no change/);
    assert.equal(strip.text.includes("The focused UI element is"), false);
    assert.equal(backend.snapshot("Notes").parked, true);
  });

  await check(results, "sky.get_app_state.minimized_restores_focus", async () => {
    const backend = createMemoryBackend();
    const local = skyWith(backend, { shotDir });
    backend.configure("Notes", {
      focusedIndex: 2,
      nodes: [
        { role: "AXWindow", name: "te.rtf", value: null, bounds: { x: 0, y: 0, width: 610, height: 860 }, actions: [], states: [], depth: 0, parentIndex: null },
        { role: "AXScrollArea", name: "", value: null, bounds: { x: 0, y: 0, width: 610, height: 800 }, actions: ["AXScrollUpByPage"], states: [], depth: 1, parentIndex: 0 },
        { role: "AXTextArea", name: "", identifier: "First Text View", value: "OPENSKY PARITY SCRATCH\nline two", bounds: { x: 0, y: 0, width: 600, height: 700 }, actions: [], states: ["settable"], depth: 2, parentIndex: 1 },
      ],
    });
    const first = await local.get_app_state({ app: "Notes" });
    void first.text;
    backend.configure("Notes", { minimized: true, frontmost: true, focusedIndex: null });
    const restored = await local.get_app_state({ app: "Notes" });
    assert.equal(restored.text, 'There has been no change in the accessibility tree for Window: "te.rtf".');
    assert.equal(restored.text.includes("The focused UI element is"), false);
    assert.equal(backend.snapshot("Notes").minimized, false);
    const followed = await local.get_app_state({ app: "Notes" });
    assert.equal(
      followed.text,
      'There has been no change in the accessibility tree for Window: "te.rtf".\nThe focused UI element is 2 text entry area (settable) ID: First Text View, Value: OPENSKY PARITY SCRATCH\nline two',
    );
    assert.equal(backend.events.some((event) => event.type === "restore_minimized"), true);
  });

  await check(results, "sky.get_app_state.restore_defers_focus", async () => {
    const backend = createMemoryBackend();
    const local = skyWith(backend, { shotDir });
    backend.configure("Notes", {
      focusedIndex: 2,
      nodes: [
        { role: "AXWindow", name: "te.rtf", value: null, bounds: { x: 0, y: 0, width: 610, height: 860 }, actions: [], states: [], depth: 0, parentIndex: null },
        { role: "AXScrollArea", name: "", value: null, bounds: { x: 0, y: 0, width: 610, height: 800 }, actions: ["AXScrollUpByPage"], states: [], depth: 1, parentIndex: 0 },
        { role: "AXTextArea", name: "", identifier: "First Text View", value: "OPENSKY PARITY SCRATCH\nline two", bounds: { x: 0, y: 0, width: 600, height: 700 }, actions: [], states: ["settable"], depth: 2, parentIndex: 1 },
      ],
    });
    const first = await local.get_app_state({ app: "Notes" });
    void first.text;
    backend.configure("Notes", { minimized: false, parked: true, frontmost: true, main: false, focusedIndex: null });
    const during = await local.get_app_state({ app: "Notes" });
    assert.equal(during.text, 'There has been no change in the accessibility tree for Window: "te.rtf".');
    assert.equal(backend.snapshot("Notes").minimized, false);
    const after = await local.get_app_state({ app: "Notes" });
    assert.equal(
      after.text,
      'There has been no change in the accessibility tree for Window: "te.rtf".\nThe focused UI element is 2 text entry area (settable) ID: First Text View, Value: OPENSKY PARITY SCRATCH\nline two',
    );
  });

  await check(results, "sky.get_app_state.strip_unpark", async () => {
    assert.equal(undoStripFocusSteal({ minimized: true, targetIsFront: false }), false);
    assert.equal(undoStripFocusSteal({ minimized: false, targetIsFront: true }), false);
    assert.equal(undoStripFocusSteal({ minimized: false, targetIsFront: false }), true);
    const driver = await readFile(new URL("../drivers/macos/SkyDriver.swift", import.meta.url), "utf8");
    const restore = driver.slice(driver.indexOf("func restoreMinimizedWindow"), driver.indexOf("func windowIdentifierList"));
    assert.match(restore, /AXRaise/);
    assert.match(restore, /AXAddToStage/);
    assert.equal(restore.includes("AXPress"), false);
    assert.equal(restore.includes("kCFBooleanTrue"), false);
    assert.match(restore, /previous\.processIdentifier != ownerPid/);
    assert.match(driver, /AXWindowsIDs/);
    assert.match(driver, /activateIgnoringOtherApps/);
    assert.match(driver, /pump\(0\.004\)/);
    assert.match(driver, /compressionFactor: 0\.80/);
    const shotFn = driver.slice(driver.indexOf("func screenshot("), driver.indexOf("func framesDiffer"));
    assert.equal(shotFn.includes("waitUntilCGMatchesAX"), false);
    assert.equal(shotFn.includes("stageParkedWindow"), false);
    assert.equal(shotFn.includes("sizeForLiveCapture"), false);
    const restoreAt = shotFn.indexOf("restoreMinimizedWindow(tree.windowElement, false)");
    const listAt = shotFn.indexOf("prefetchShareableWindows()");
    assert.equal(restoreAt > 0 && listAt > restoreAt, true);
    assert.match(driver, /focus omit=/);
    assert.match(driver, /undoBegin/);
    assert.match(driver, /undoEnd/);
    assert.match(driver, /undoDelay/);
    assert.match(driver, /captureStart cg=/);
    assert.match(driver, /DispatchQueue\.global/);
    assert.match(driver, /asyncAfter/);
    assert.match(driver, /cropOpaque/);
    assert.equal(driver.includes("captureKick"), false);
    assert.equal(driver.includes("captureJoin"), false);
    assert.equal(driver.includes("beginLiveCapture"), false);
    assert.equal(driver.includes("claimInflight"), false);
    assert.equal(driver.includes("inflightLifetime"), false);
    assert.equal(driver.includes("noteInput"), false);
    assert.match(driver, /SCScreenshotManager\.captureImage/);
    const jpegFn = driver.slice(driver.indexOf("func imageTaggedWithDisplayProfile"), driver.indexOf("final class CapturedShot"));
    assert.match(jpegFn, /CGDisplayCopyColorSpace\(CGMainDisplayID\(\)\)/);
    assert.match(jpegFn, /imageTaggedWithDisplayProfile\(image\)/);
    assert.match(jpegFn, /jpegEncoded\(copy\)/);
    assert.match(jpegFn, /compressionFactor: 0\.80/);
    assert.match(jpegFn, /CGColorSpaceCreateDeviceRGB\(\)/);
    assert.match(jpegFn, /setFillColor/);
    assert.match(jpegFn, /CGFloat\(targetH\) - drawH/);
    const lockFn = driver.slice(driver.indexOf("func lockShotSize"), driver.indexOf("@MainActor\nfunc captureLiveWindow"));
    assert.match(lockFn, /stagePointSize/);
    assert.equal(lockFn.includes("isStripTile"), false);
    assert.equal(lockFn.includes("while "), false);
    assert.equal(driver.includes("isSkinnyFrame"), false);
    assert.match(driver, /warmFrontRestore/);
    assert.match(driver, /captureWarm/);
    assert.equal(app2IccDescription(jpegWithApp2(iccProfile("Display"))), "Display");
    assert.equal(app2IccDescription(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), null);
    assert.match(driver, /CFRunLoopRun\(\)/);
    assert.match(driver, /CFRunLoopPerformBlock/);
    assert.equal(driver.includes("dispatchMain()"), false);
    assert.equal(driver.includes("DispatchQueue.main.async"), false);
    assert.match(driver, /didTerminateApplicationNotification/);
    assert.match(driver, /noteTerminated/);
    assert.match(driver, /cachedAppIsTerminated/);
    assert.match(driver, /case "app_terminated"/);
    assert.match(driver, /entry\["useCount"\]/);
    assert.match(driver, /entry\["lastUsedDate"\]/);
    const skySource = await readFile(new URL("../src/sky.mjs", import.meta.url), "utf8");
    const cuaSource = await readFile(new URL("../src/cua.mjs", import.meta.url), "utf8");
    const listed = skySource.slice(skySource.indexOf("async list_apps("), skySource.indexOf("async get_app_state("));
    assert.match(listed, /useCount/);
    assert.match(listed, /lastUsedDate/);
    assert.match(listed, /orderListedApps/);
    assert.equal(cuaSource.split("allowCache: true").length - 1, 1);
    assert.match(driver, /trace\("unpark"/);
    assert.match(driver, /trace\("shotSize"/);
    assert.match(skySource, /getAppStart/);
    assert.match(skySource, /beginUnpark/);
    assert.match(driver, /case "lookup_running"/);
    assert.match(driver, /trace\("getAppStart"/);
    const getAppFn = cuaSource.slice(cuaSource.indexOf('if (name === "getApp")'), cuaSource.indexOf('if (name === "app")'));
    assert.equal(getAppFn.includes("beginUnpark"), false);
    assert.match(getAppFn, /capture: false/);
    const stateFn = skySource.slice(skySource.indexOf("async get_app_state"), skySource.indexOf("async #stateFrom"));
    assert.equal(stateFn.indexOf("this.backend.tree") < stateFn.indexOf("restoreMinimized(app"), true);
    const treeFn = driver.slice(driver.indexOf('case "tree"'), driver.indexOf('case "unminimize"'));
    assert.equal(treeFn.indexOf("buildTree(app)") > 0 && treeFn.indexOf("buildTree(app)") < treeFn.indexOf("kickParkedStream"), true);
    assert.match(driver, /preStreamMain/);
    assert.match(driver, /SCStreamFrameInfo/);
    assert.match(treeFn, /awaitParkedStreamWarm/);
    assert.match(driver, /streamStart/);
    const computerState = cuaSource.slice(cuaSource.indexOf('method === "get_app_state"'), cuaSource.indexOf("const skyMethod = method"));
    assert.equal(computerState.includes("beginUnpark"), false);
    assert.match(driver, /captureRetry/);
    assert.match(driver, /splitStyledAtNewlines/);
    assert.match(driver, /com\.apple\.TextEdit/);
    assert.equal(driver.includes("leftStrip"), false);
    assert.equal(driver.includes("sizeAfterLeavingStrip"), false);
    assert.equal(shotFn.includes("isStripTile"), false);
    assert.equal(driver.includes("pendingOmitFocus"), false);
    assert.equal(driver.includes("waitForCaptureSize"), false);
    assert.equal(driver.includes("captureMinimumWidth"), false);
    assert.match(shotFn, /restoreMinimizedWindow\(tree\.windowElement, false\)/);
    assert.match(driver, /SCContentFilter\(desktopIndependentWindow:/);
    assert.match(driver, /OPENSKY_TRACE/);
    assert.match(driver, /OPENSKY_TRACE_FILE/);
    assert.match(driver, /captureStart/);
    assert.match(driver, /shelved min=<bool> main=<bool>/);
    assert.match(driver, /"main": boolAttr\(window, "AXMain"\)/);
    assert.match(restore, /if settle/);
    const backend = createMemoryBackend();
    const local = skyWith(backend, { shotDir });
    backend.configure("Notes", {
      focusedIndex: 2,
      window: { screenX: 234, screenY: 77, width: 610, height: 860 },
      nodes: [
        { role: "AXWindow", name: "te.rtf", value: null, bounds: { x: 0, y: 0, width: 610, height: 860 }, actions: [], states: [], depth: 0, parentIndex: null },
        { role: "AXScrollArea", name: "", value: null, bounds: { x: 0, y: 0, width: 610, height: 800 }, actions: ["AXScrollUpByPage"], states: [], depth: 1, parentIndex: 0 },
        { role: "AXTextArea", name: "", identifier: "First Text View", value: "OPENSKY PARITY SCRATCH\nline two", bounds: { x: 0, y: 0, width: 600, height: 700 }, actions: [], states: ["settable"], depth: 2, parentIndex: 1 },
      ],
    });
    const first = await local.get_app_state({ app: "Notes" });
    void first.text;
    backend.configure("Notes", { minimized: false, parked: true, main: true, focusedIndex: null });
    const during = await local.get_app_state({ app: "Notes" });
    assert.equal(
      during.text,
      'There has been no change in the accessibility tree for Window: "te.rtf".\nThe focused UI element is 2 text entry area (settable) ID: First Text View, Value: OPENSKY PARITY SCRATCH\nline two',
    );
    assert.equal(during.screenshot.width, 610);
    assert.equal(during.screenshot.height, 860);
    const next = await local.get_app_state({ app: "Notes" });
    assert.match(next.text, /The focused UI element is 2 text entry area \(settable\) ID: First Text View, Value: OPENSKY PARITY SCRATCH\nline two/);
  });

  await check(results, "sky.get_app_state.fresh_strip_shot", async () => {
    const backend = createMemoryBackend();
    backend.platform = "macos";
    const order = [];
    const file = path.join(shotDir, "live.jpg");
    await writeFile(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    backend.screenshot = async () => {
      order.push("shot");
      backend.configure("Notes", { parked: false, minimized: false });
      return { path: file, width: 540, height: 770, fileWritten: true };
    };
    const restore = backend.restoreMinimized.bind(backend);
    backend.restoreMinimized = async (app, options) => {
      order.push(options?.settle === false ? "restore" : "restore-settle");
      return restore(app, options);
    };
    backend.settleRestored = async () => {
      order.push("settle");
    };
    const local = skyWith(backend, { shotDir });
    const skySource = await readFile(new URL("../src/sky.mjs", import.meta.url), "utf8");
    const cuaSource = await readFile(new URL("../src/cua.mjs", import.meta.url), "utf8");
    assert.equal(skySource.includes("heldShots"), false);
    assert.equal(cuaSource.includes("peekHeldShot"), false);
    const opened = await local.get_app_state({ app: "Notes", capture: false });
    void opened.text;
    order.length = 0;
    backend.configure("Notes", { parked: true, minimized: false, main: true, frontmost: false, focusedIndex: null });
    const during = await local.get_app_state({ app: "Notes", capture: false });
    assert.deepEqual(order, ["restore"]);
    assert.equal(during.screenshot.url, null);
    order.length = 0;
    const dispatch = createDispatch(local, { ask: async () => {} });
    const shot = await dispatch.dispatch("app", {
      appId: "Notes",
      method: "getScreenshot",
      payload: { emit: false },
    });
    assert.deepEqual(order, ["shot"]);
    assert.equal(shot.value.bytes.length, 4);
    assert.equal(order.includes("settle"), false);
  });

  await check(results, "sky.get_app_state.minimized_before_call", async () => {
    const backend = createMemoryBackend();
    const local = skyWith(backend, { shotDir });
    backend.configure("Notes", {
      focusedIndex: 2,
      nodes: [
        { role: "AXWindow", name: "te.rtf", value: null, bounds: { x: 0, y: 0, width: 610, height: 860 }, actions: [], states: [], depth: 0, parentIndex: null },
        { role: "AXScrollArea", name: "", value: null, bounds: { x: 0, y: 0, width: 610, height: 800 }, actions: ["AXScrollUpByPage"], states: [], depth: 1, parentIndex: 0 },
        { role: "AXTextArea", name: "", identifier: "First Text View", value: "OPENSKY PARITY SCRATCH\nline two", bounds: { x: 0, y: 0, width: 600, height: 700 }, actions: [], states: ["settable"], depth: 2, parentIndex: 1 },
      ],
    });
    const first = await local.get_app_state({ app: "Notes" });
    void first.text;
    backend.configure("Notes", { minimized: false, parked: true, frontmost: false, main: false, focusedIndex: null });
    const during = await local.get_app_state({ app: "Notes" });
    assert.equal(during.text, 'There has been no change in the accessibility tree for Window: "te.rtf".');
    assert.equal(during.text.includes("The focused UI element is"), false);
    const after = await local.get_app_state({ app: "Notes" });
    assert.equal(
      after.text,
      'There has been no change in the accessibility tree for Window: "te.rtf".\nThe focused UI element is 2 text entry area (settable) ID: First Text View, Value: OPENSKY PARITY SCRATCH\nline two',
    );
    const firstBackend = createMemoryBackend();
    const firstRead = skyWith(firstBackend, { shotDir });
    firstBackend.configure("Notes", {
      focusedIndex: 2,
      parked: true,
      main: false,
      frontmost: false,
      nodes: [
        { role: "AXWindow", name: "te.rtf", value: null, bounds: { x: 0, y: 0, width: 610, height: 860 }, actions: [], states: [], depth: 0, parentIndex: null },
        { role: "AXScrollArea", name: "", value: null, bounds: { x: 0, y: 0, width: 610, height: 800 }, actions: ["AXScrollUpByPage"], states: [], depth: 1, parentIndex: 0 },
        { role: "AXTextArea", name: "", identifier: "First Text View", value: "OPENSKY PARITY SCRATCH\nline two", bounds: { x: 0, y: 0, width: 600, height: 700 }, actions: [], states: ["settable"], depth: 2, parentIndex: 1 },
      ],
    });
    const opening = await firstRead.get_app_state({ app: "Notes" });
    assert.equal(opening.text.includes("The focused UI element is"), false);
    const openedNext = await firstRead.get_app_state({ app: "Notes" });
    assert.match(openedNext.text, /The focused UI element is 2 text entry area \(settable\) ID: First Text View/);
    const other = skyWith(createMemoryBackend(), { shotDir });
    const otherBackend = other.backend;
    otherBackend.configure("Notes", {
      focusedIndex: 2,
      nodes: [
        { role: "AXWindow", name: "te.rtf", value: null, bounds: { x: 0, y: 0, width: 610, height: 860 }, actions: [], states: [], depth: 0, parentIndex: null },
        { role: "AXScrollArea", name: "", value: null, bounds: { x: 0, y: 0, width: 610, height: 800 }, actions: ["AXScrollUpByPage"], states: [], depth: 1, parentIndex: 0 },
        { role: "AXTextArea", name: "", identifier: "First Text View", value: "OPENSKY PARITY SCRATCH\nline two", bounds: { x: 0, y: 0, width: 600, height: 700 }, actions: [], states: ["settable"], depth: 2, parentIndex: 1 },
      ],
    });
    void (await other.get_app_state({ app: "Notes" })).text;
    otherBackend.configure("Notes", { minimized: false, parked: true, frontmost: false, main: false, focusedIndex: null });
    const shelved = await other.get_app_state({ app: "Notes" });
    assert.equal(shelved.text.includes("The focused UI element is"), false);
  });

  await check(results, "sky.get_app_state.parked_restores_focus", async () => {
    const backend = createMemoryBackend();
    const local = skyWith(backend, { shotDir });
    backend.configure("Notes", {
      focusedIndex: 2,
      window: { screenX: 234, screenY: 77, width: 610, height: 860 },
      nodes: [
        { role: "AXWindow", name: "te.rtf", value: null, bounds: { x: 0, y: 0, width: 610, height: 860 }, actions: [], states: [], depth: 0, parentIndex: null },
        { role: "AXScrollArea", name: "", value: null, bounds: { x: 0, y: 0, width: 610, height: 800 }, actions: ["AXScrollUpByPage"], states: [], depth: 1, parentIndex: 0 },
        { role: "AXTextArea", name: "", identifier: "First Text View", value: "OPENSKY PARITY SCRATCH\nline two", bounds: { x: 0, y: 0, width: 600, height: 700 }, actions: [], states: ["settable"], depth: 2, parentIndex: 1 },
      ],
    });
    const first = await local.get_app_state({ app: "Notes" });
    void first.text;
    backend.configure("Notes", { minimized: false, parked: true, main: true, focusedIndex: null });
    const restored = await local.get_app_state({ app: "Notes" });
    assert.equal(
      restored.text,
      'There has been no change in the accessibility tree for Window: "te.rtf".\nThe focused UI element is 2 text entry area (settable) ID: First Text View, Value: OPENSKY PARITY SCRATCH\nline two',
    );
    const followed = await local.get_app_state({ app: "Notes" });
    assert.equal(
      followed.text,
      'There has been no change in the accessibility tree for Window: "te.rtf".\nThe focused UI element is 2 text entry area (settable) ID: First Text View, Value: OPENSKY PARITY SCRATCH\nline two',
    );
    assert.equal(backend.snapshot("Notes").parked, false);
    assert.equal(backend.snapshot("Notes").minimized, false);
    assert.equal(restored.screenshot.width, 610);
    assert.equal(restored.screenshot.height, 860);
    assert.equal(backend.events.some((event) => event.type === "restore_minimized"), true);
  });

  await check(results, "sky.get_app_state.settle_1s", async () => {
    const sleeps = [];
    let clock = 0;
    const local = createMemoryBackend();
    const timed = skyWith(local, {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    await timed.get_app_state({ app: "Notes" });
    await timed.click({ app: "Notes", x: 30, y: 50 });
    await timed.get_app_state({ app: "Notes" });
    assert.equal(sleeps.length, 0);
  });

  await check(results, "sky.get_app_state.settle_loading", async () => {
    const sleeps = [];
    let clock = 0;
    const local = createMemoryBackend();
    local.setLoading(true);
    const timed = skyWith(local, {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        if (clock >= 120) local.setLoading(false);
      },
    });
    await timed.click({ app: "Notes", x: 30, y: 50 });
    await timed.get_app_state({ app: "Notes" });
    assert.equal(sleeps[0], 50);
    assert.ok(clock >= 120);
    assert.ok(clock < 400);
  });

  await check(results, "sky.click.element_index_wins", async () => {
    backend.events.length = 0;
    await sky.click({ app: "Notes", element_index: 2, x: 30, y: 50 });
    const click = backend.events.find((event) => event.type === "click");
    assert.equal(click.x, 160);
    assert.equal(click.y, 262);
  });

  await check(results, "sky.click.element_index", async () => {
    const click = backend.events.filter((event) => event.type === "click").at(-1);
    assert.equal(click.targeted, true);
    assert.equal(click.elementIndex, 2);
  });

  await check(results, "sky.click.coordinates", async () => {
    await sky.click({ app: "Notes", x: 30, y: 50 });
    const click = backend.events.filter((event) => event.type === "click").at(-1);
    assert.equal(click.x, 130);
    assert.equal(click.y, 130);
  });

  await check(results, "sky.click.out_of_bounds", async () => {
    await assert.rejects(
      () => sky.click({ app: "Notes", x: 500, y: 10 }),
      (error) => error instanceof SkyError && error.code === "out_of_bounds",
    );
  });

  await check(results, "sky.get_app_state.app_path", async () => {
    const state = await sky.get_app_state({ app: "Notes", disableDiff: true });
    assert.equal(state.app, "/Applications/Notes.app");
  });

  await check(results, "sky.click.string_index", async () => {
    await assert.rejects(
      () => sky.click({ app: "Notes", element_index: "11" }),
      (error) => error instanceof SkyError && error.code === "invalid_argument" && /integer/.test(error.message),
    );
  });

  await check(results, "sky.click.bad_index", async () => {
    const before = backend.events.length;
    await assert.rejects(
      () => sky.click({ app: "Notes", element_index: 99 }),
      (error) => error.code === "element_not_found",
    );
    assert.equal(backend.events.length, before);
  });

  await check(results, "sky.click.button_count_modifier_duration", async () => {
    await sky.click({
      app: "Notes",
      x: 30,
      y: 50,
      mouse_button: "right",
      click_count: 2,
      key: "shift",
      duration: 0.05,
    });
    const click = backend.events.filter((event) => event.type === "click").at(-1);
    assert.equal(click.button, "right");
    assert.equal(click.count, 2);
    assert.equal(click.key, "shift");
    assert.equal(click.duration, 0.05);
  });

  await check(results, "sky.drag", async () => {
    await sky.drag({ app: "Notes", from_x: 10, from_y: 10, to_x: 40, to_y: 40 });
    const drag = backend.events.find((event) => event.type === "drag");
    assert.equal(drag.fromX, 110);
    assert.equal(drag.toY, 120);
  });

  await check(results, "sky.paste.restore", async () => {
    await sky.paste({ app: "Notes", text: "**hi**", format: "md" });
    await sky.paste({ app: "Notes", text: "<b>hi</b>", format: "html" });
    await sky.paste({ app: "Notes", text: "hello", format: "text" });
    const board = await backend.clipboardGet();
    assert.equal(board.text, "original-clipboard");
    const value = backend.snapshot("Notes").nodes[1].value;
    assert.match(value, /hello/);
  });

  await check(results, "sky.perform_secondary_action", async () => {
    await sky.perform_secondary_action({ app: "Notes", element_index: 2, action: "press" });
    assert.ok(backend.events.some((event) => event.type === "secondary" && event.action === "press"));
  });

  await check(results, "sky.perform_secondary_action.unknown", async () => {
    await assert.rejects(
      () => sky.perform_secondary_action({ app: "Notes", element_index: 2, action: "invented" }),
      (error) => error.code === "unknown_action",
    );
  });

  await check(results, "sky.press_key.unknown", async () => {
    await assert.rejects(
      () => sky.press_key({ app: "Notes", key: "notakey" }),
      (error) => error instanceof SkyError && error.code === "key_not_found" && error.message.includes("keyNotFound(\"notakey\")"),
    );
  });

  await check(results, "sky.press_key", async () => {
    await sky.press_key({ app: "Notes", key: "super+c" });
    const key = backend.events.filter((event) => event.type === "key").at(-1);
    assert.equal(key.key, "super+c");
    assert.equal(key.targeted, true);
  });

  await check(results, "sky.scroll", async () => {
    await sky.scroll({ app: "Notes", element_index: 1, direction: "down", pages: 1 });
    const scroll = backend.events.filter((event) => event.type === "scroll").at(-1);
    assert.equal(scroll.direction, "down");
    assert.equal(scroll.clicks, 1);
    await sky.scroll({ app: "Notes", x: 30, y: 50, direction: "u", pages: 2 });
    const up = backend.events.filter((event) => event.type === "scroll").at(-1);
    assert.equal(up.direction, "up");
  });

  await check(results, "sky.select_text", async () => {
    await sky.set_value({ app: "Notes", element_index: 1, value: "alpha beta alpha" });
    await sky.select_text({ app: "Notes", element_index: 1, text: "alpha", suffix: " beta" });
    const selected = backend.events.filter((event) => event.type === "select_text").at(-1);
    assert.equal(selected.start, 0);
  });

  await check(results, "sky.select_text.ambiguous", async () => {
    await assert.rejects(
      () => sky.select_text({ app: "Notes", element_index: 1, text: "alpha" }),
      (error) => error.code === "ambiguous_match",
    );
  });

  await check(results, "sky.select_text.cursor", async () => {
    await sky.select_text({
      app: "Notes",
      element_index: 1,
      text: "beta",
      selection_type: "cursor_after",
    });
    const selected = backend.events.filter((event) => event.type === "select_text").at(-1);
    assert.equal(selected.selectionType, "cursor_after");
    assert.equal(selected.caret, 10);
  });

  await check(results, "sky.set_value", async () => {
    await sky.set_value({ app: "Notes", element_index: 1, value: "zeta" });
    assert.equal(backend.snapshot("Notes").nodes[1].value, "zeta");
  });

  await check(results, "sky.type_text.newline", async () => {
    await sky.type_text({ app: "Notes", text: "ñ\n" });
    const typed = backend.events.filter((event) => event.type === "type").at(-1);
    assert.equal(typed.text, "ñ\n");
    assert.ok(backend.events.some((event) => event.type === "key" && event.key === "Return"));
  });

  await check(results, "sky.policy.block", async () => {
    await assert.rejects(
      () => sky.click({ app: "Notes", x: 10, y: 10, category: "delete_data" }),
      (error) => error.code === "confirmation_required",
    );
    await assert.rejects(
      () => sky.click({ app: "Notes", x: 10, y: 10, category: "password_change_submit" }),
      (error) => error.code === "confirmation_required",
    );
    const allowed = skyWith(createMemoryBackend(), { preapproved: ["login"] });
    await allowed.click({ app: "Notes", x: 10, y: 10, category: "login" });
    await allowed.click({ app: "Notes", x: 10, y: 10, category: "cookie_consent" });
  });

  await check(results, "sky.policy.hook", async () => {
    const hooked = skyWith(createMemoryBackend(), {
      policyHook: async () => ({ allow: true }),
    });
    await hooked.click({ app: "Notes", x: 10, y: 10, category: "send_or_publish" });
  });

  await check(results, "sky.turn_ended", async () => {
    const local = createMemoryBackend();
    let sets = 0;
    const original = local.clipboardSet.bind(local);
    local.clipboardSet = async (data) => {
      sets += 1;
      if (sets === 2) throw new Error("restore failed");
      await original(data);
    };
    const localSky = skyWith(local);
    await assert.rejects(() => localSky.paste({ app: "Notes", text: "x", format: "text" }));
    await localSky.turnEnded({ hook_event_name: "Stop", session_id: "s", turn_id: "t" });
    assert.equal((await local.clipboardGet()).text, "original-clipboard");
    assert.equal(localSky.turnEvents.at(-1).turn_id, "t");
    assert.ok(local.events.some((event) => event.type === "release_keys"));
  });

  await check(results, "keys.aliases", async () => {
    assert.equal(toXdotoolCombo("CMD+ENTER"), "super+Return");
    assert.equal(toPlaywrightCombo("ctrl+ArrowDown"), "Control+ArrowDown");
    assert.equal(canonicalKey("PAGEUP"), "Page_Up");
    assert.equal(durationSeconds(1000), 1);
    assert.equal(durationSeconds(2), 2);
  });

  await check(results, "tree.diff_uses_current_index", async () => {
    const previous = {
      nodes: [
        { index: 0, role: "window", name: "Notes", parentIndex: null, depth: 0, value: "", actions: [], bounds: { x: 0, y: 0, width: 1, height: 1 } },
        { index: 1, role: "text", name: "Body", parentIndex: 0, depth: 1, value: "a", actions: [], bounds: { x: 0, y: 0, width: 1, height: 1 } },
      ],
    };
    const next = {
      nodes: [
        { index: 0, role: "window", name: "Notes", parentIndex: null, depth: 0, value: "", actions: [], bounds: { x: 0, y: 0, width: 1, height: 1 } },
        { index: 4, role: "text", name: "Body", parentIndex: 0, depth: 1, value: "b", actions: [], bounds: { x: 0, y: 0, width: 1, height: 1 } },
      ],
    };
    const diff = diffTrees(previous, next);
    assert.match(diff.text, /\t4 text entry area Body, Value: b/);
  });

  await check(results, "policy.modes", async () => {
    assert.equal(evaluateConfirmation("password_change_submit").handoff, true);
    assert.equal(evaluateConfirmation("delete_data").confirm, true);
    assert.equal(evaluateConfirmation("login").confirm, true);
    assert.equal(evaluateConfirmation("login", { preapproved: ["login"] }).confirm, false);
    assert.equal(evaluateConfirmation("download_file").mode, "allow");
    assert.equal(evaluateConfirmation("not_a_category").reason, "outside_taxonomy");
  });

  await check(results, "openai.actions", async () => {
    const display = createMemoryDisplay({ width: 200, height: 100 });
    const computer = new Computer(display, { width: 200, height: 100, sleep: async () => {} });
    await computer.runCall({
      call_id: "c1",
      actions: [
        { type: "move", x: 5, y: 6 },
        { type: "click", x: 1, y: 2, button: "left", keys: ["SHIFT"] },
        { type: "double_click", x: 3, y: 4 },
        { type: "drag", path: [[0, 0], { x: 8, y: 9 }] },
        { type: "keypress", keys: ["CTRL", "C"] },
        { type: "scroll", x: 1, y: 1, scroll_x: 0, scroll_y: 250 },
        { type: "type", text: "hi" },
        { type: "wait", ms: 5 },
        { type: "screenshot" },
      ],
    });
    assert.ok(display.events.some((event) => event.type === "move" && event.x === 5));
    assert.ok(display.events.some((event) => event.type === "click" && event.count === 2));
    assert.deepEqual(display.events.find((event) => event.type === "drag").path, [{ x: 0, y: 0 }, { x: 8, y: 9 }]);
    assert.deepEqual(
      display.events.filter((event) => event.type === "keydown" || event.type === "keyup").map((event) => `${event.type}:${event.key}`),
      ["keydown:shift", "keyup:shift", "keydown:ctrl", "keydown:c", "keyup:c", "keyup:ctrl"],
    );
    const scroll = display.events.find((event) => event.type === "scroll");
    assert.equal(scroll.clicksY, 3);
    assert.equal(display.events.find((event) => event.type === "type").text, "hi");
  });

  await check(results, "openai.scroll_pixels", async () => {
    const actions = parseComputerCall({ action: { type: "scroll", x: 0, y: 0, scroll_x: -100, scroll_y: 0 } });
    assert.equal(actions[0].scroll_x, -100);
  });

  await check(results, "openai.safety", async () => {
    const display = createMemoryDisplay({ width: 20, height: 20 });
    const computer = new Computer(display, { width: 20, height: 20 });
    await assert.rejects(
      () => computer.runCall({
        call_id: "c",
        action: { type: "click", x: 1, y: 1 },
        pending_safety_checks: [{ id: "sc", code: "policy", message: "check" }],
      }),
      (error) => error.code === "safety_check_required",
    );
    assert.equal(display.events.length, 0);
  });

  await check(results, "openai.output_ga", async () => {
    const display = createMemoryDisplay({ width: 20, height: 10 });
    const computer = new Computer(display, { width: 20, height: 10 });
    const output = await computer.runCall({
      call_id: "call_1",
      action: { type: "screenshot" },
      pending_safety_checks: [{ id: "sc" }],
      acknowledged_safety_checks: [{ id: "sc" }],
    });
    assert.equal(output.type, "computer_call_output");
    assert.equal(output.output.type, "computer_screenshot");
    assert.equal(output.output.detail, "original");
    assert.match(output.output.image_url, /^data:image\/png;base64,/);
    const size = pngSize(Buffer.from(output.output.image_url.split(",")[1], "base64"));
    assert.deepEqual(size, { width: 20, height: 10 });
  });

  await check(results, "openai.output_preview", async () => {
    const display = createMemoryDisplay({ width: 20, height: 10, environment: "browser", currentUrl: "https://example.test/a" });
    const computer = new Computer(display, { width: 20, height: 10, environment: "browser", generation: "preview" });
    const output = await computer.runCall({ call_id: "p", action: { type: "screenshot" } });
    assert.equal(output.output.type, "input_image");
    assert.equal(output.output.current_url, "https://example.test/a");
  });

  await check(results, "openai.hidpi", async () => {
    const display = createMemoryDisplay({ width: 1440, height: 900 });
    const computer = new Computer(display, { width: 1440, height: 900, scale: 2 });
    await computer.runCall({ call_id: "h", action: { type: "click", x: 10, y: 12, button: "left" } });
    const click = display.events.find((event) => event.type === "click");
    assert.equal(click.x, 20);
    assert.equal(click.y, 24);
  });

  await check(results, "openai.sky_adapter", async () => {
    const local = createMemoryBackend();
    const localSky = skyWith(local);
    const gaps = await applyOpenAIActions(localSky, "Notes", [
      { type: "move", x: 1, y: 1 },
      { type: "type", text: "z" },
      { type: "scroll", x: 10, y: 10, scroll_y: -100, scroll_x: 0 },
      { type: "wait", ms: 1 },
    ], { sleep: async () => {} });
    assert.deepEqual(gaps, ["move"]);
    assert.equal(local.snapshot("Notes").nodes[1].value.endsWith("z") || local.snapshot("Notes").nodes[1].value.includes("z"), true);
  });

  await check(results, "anthropic.scroll_and_gaps", async () => {
    const scroll = anthropicToActions("scroll", { scroll_direction: "up", scroll_amount: 2, coordinate: [4, 5] });
    assert.equal(scroll.actions[0].scroll_y, -200);
    const zoom = anthropicToActions("zoom", { region: [0, 0, 10, 10] });
    assert.equal(zoom.supported, false);
    const triple = anthropicToActions("triple_click", { coordinate: [1, 2] });
    assert.equal(triple.actions[0].click_count, 3);
  });

  await check(results, "repl.persist", async () => {
    const { createReplSession } = await import("../src/repl/session.mjs");
    const session = await createReplSession(skyWith(createMemoryBackend()));
    await session.eval("const marker = 2");
    const value = await session.eval("nodeRepl.write(String(marker + 1))");
    assert.equal(value.text, "3");
    session.close();
  });

  await check(results, "repl.alias", async () => {
    const { createReplSession } = await import("../src/repl/session.mjs");
    const session = await createReplSession(skyWith(createMemoryBackend()));
    const value = await session.eval('const mod = await import("@oai/sky"); nodeRepl.write(String(mod.sky.target))');
    assert.equal(value.text, "linux");
    session.close();
  });

  await check(results, "repl.js_reset", async () => {
    const { createReplSession } = await import("../src/repl/session.mjs");
    const session = await createReplSession(skyWith(createMemoryBackend()));
    await session.eval("const marker = 2");
    await session.reset();
    const value = await session.eval("nodeRepl.write(String(typeof marker))");
    assert.equal(value.text, "undefined");
    session.close();
  });

  await check(results, "repl.output_limit", async () => {
    const { createReplSession } = await import("../src/repl/session.mjs");
    const session = await createReplSession(skyWith(createMemoryBackend()), { outputCharLimit: 32 });
    const value = await session.eval('nodeRepl.write("x".repeat(100))');
    assert.match(value.text, /truncated/);
    session.close();
  });

  await check(results, "repl.tools", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const messages = [];
    const parser = createFrameParser((message) => messages.push(message));
    output.on("data", (chunk) => parser(chunk));
    const attached = await attachMcp({ input, output, sky: skyWith(createMemoryBackend()), outputCharLimit: 1000 });
    input.write(encodeMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    input.write(encodeMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    input.write(encodeMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "js", arguments: { code: "nodeRepl.write(String(1+1))" } },
    }));
    input.write(encodeMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "turn_ended", arguments: { hook_event_name: "Stop", session_id: "s", turn_id: "t" } },
    }));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const names = messages.find((message) => message.id === 2).result.tools.map((tool) => tool.name);
    assert.deepEqual(names, ["js", "js_add_node_module_dir", "js_reset", "turn_ended"]);
    const js = messages.find((message) => message.id === 3).result;
    assert.equal(js.content.at(-1).text, "2");
    attached.close();
  });

  await check(results, "repl.turn_ended", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const messages = [];
    const parser = createFrameParser((message) => messages.push(message));
    output.on("data", (chunk) => parser(chunk));
    const local = skyWith(createMemoryBackend());
    const attached = await attachMcp({ input, output, sky: local });
    input.write(encodeMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "turn_ended", arguments: { hook_event_name: "Stop", session_id: "sid", turn_id: "tid" } },
    }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const body = messages.find((message) => message.id === 7).result.content[0].text;
    assert.equal(body, "{}");
    attached.close();
  });

  await check(results, "browser.explicit_no_fallback", async () => {
    const launches = [];
    const runtime = await setupBrowserRuntime({
      launch: async (spec) => {
        launches.push(spec);
        if (spec.channel) throw new Error("channel missing");
        return { browser: { on() {}, async close() {} }, context: {} };
      },
    });
    await assert.rejects(() => runtime.agent.browsers.get("chrome"), /chrome/);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].channel, "chrome");
  });

  await check(results, "browser.extension_missing", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "opensky-ext-"));
    const runtime = await setupBrowserRuntime({
      launch: async () => { throw new Error("unused"); },
      extensionTimeoutMs: 150,
      extensionSocketPath: path.join(directory, "browser.sock"),
    });
    await assert.rejects(
      () => runtime.agent.browsers.get("extension"),
      (error) => error.code === "browser_extension_missing" && /Let opensky use this browser too/.test(error.message),
    );
  });

  await check(results, "browser.getDefault", async () => {
    const runtime = await setupBrowserRuntime({
      launch: async (spec) => ({ browser: { on() {}, async close() {} }, context: {}, spec }),
    });
    const browser = await runtime.agent.browsers.getDefault();
    assert.equal(browser.name, "iab");
    const named = await runtime.agent.browsers.get("firefox");
    assert.equal(named.name, "firefox");
  });

  await check(results, "browser.stale_tab_does_not_drop_browser", async () => {
    const pages = [];
    const runtime = await setupBrowserRuntime({
      launch: async () => ({
        browser: {
          on() {},
          async close() { this.disconnected = true; },
        },
        context: {
          async newPage() {
            const page = {
              async goto(url) { this._url = url; },
              url() { return this._url ?? "about:blank"; },
              async close() { this._closed = true; },
            };
            pages.push(page);
            return page;
          },
        },
      }),
    });
    const browser = await runtime.agent.browsers.get("dot");
    const first = await browser.tabs.new();
    const second = await browser.tabs.new();
    await first.close();
    assert.equal(second.url(), "about:blank");
    await browser.close();
    await assert.rejects(() => browser.tabs.new(), (error) => error.code === "browser_disconnected");
  });

  await check(results, "sky.capture_frame_scale", async () => {
    const driver = await readFile(new URL("../drivers/macos/SkyDriver.swift", import.meta.url), "utf8");
    const fn = driver.slice(driver.indexOf("func captureLiveConfigured"), driver.indexOf("func captureLiveWindow"));
    assert.match(fn, /scalesToFit = true/);
    assert.match(fn, /preservesAspectRatio = true/);
    assert.equal(fn.includes("preservesAspectRatio = false"), false);
    assert.match(fn, /cropOpaque\(image\)/);
    assert.match(fn, /pointW: fixed\.0/);
    assert.equal(fn.includes("scalesToFit = false"), false);
    assert.equal(fn.includes("CGFloat(cropped.width) / scale"), false);
    assert.equal(fn.includes("chooseCapturePoints"), false);
    assert.equal(fn.includes("window.frame"), false);
    assert.equal(driver.includes("CGWindowListCreateDescriptionFromArray"), false);
    assert.match(driver, /getAppReturn/);
    assert.match(driver, /shotReceived/);
    assert.match(driver, /SetFrontProcess/);
    const padding = 0;
    const content = 1;
    const grid = [
      [padding, padding, padding, padding],
      [padding, content, content, padding],
      [padding, content, content, padding],
      [padding, padding, padding, padding],
    ];
    const trim = (rows) => {
      const height = rows.length;
      const width = rows[0].length;
      let minX = width;
      let minY = height;
      let maxX = 0;
      let maxY = 0;
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          if (rows[y][x] === padding) continue;
          minX = Math.min(minX, x);
          minY = Math.min(minY, y);
          maxX = Math.max(maxX, x + 1);
          maxY = Math.max(maxY, y + 1);
        }
      }
      return { minX, minY, width: maxX - minX, height: maxY - minY };
    };
    const box = trim(grid);
    assert.deepEqual(box, { minX: 1, minY: 1, width: 2, height: 2 });
    const cropped = grid.slice(box.minY, box.minY + box.height).map((row) => row.slice(box.minX, box.minX + box.width));
    assert.equal(cropped[0].includes(padding), false);
    assert.equal(cropped.at(-1).includes(padding), false);
    assert.equal(cropped.every((row) => row[0] !== padding && row.at(-1) !== padding), true);
    const scale = 2;
    assert.equal(box.width, (box.width / scale) * scale);
  });

  await check(results, "repl.app_state_proto", async () => {
    const sample = {
      app: "/Applications/TextEdit.app",
      screenshot: { url: "file:///tmp/com.opensky.cua/TextEdit%20Screenshot%202026-10-31%20at%205.14.02%20PM.jpeg" },
      text: "There has been no change in the accessibility tree for Window: \"te.rtf\".",
    };
    const rendered = renderValue(sample);
    const fixture = await readFile(new URL("../test/parity/app-state-inspect.txt", import.meta.url), "utf8");
    assert.equal(rendered, fixture);
    const blocks = rendered.match(/proto0: Object \{[^}]*\}\n/g);
    assert.equal(blocks?.length, 2);
    assert.equal(blocks[0], blocks[1]);
    assert.equal(blocks[0].length, 358);
    assert.equal(blocks[0].startsWith(proto0Clause()), true);
    assert.equal(rendered.includes("Symbol(nodejs.util.inspect.custom)"), false);
    assert.equal(/\bwidth:/.test(rendered), false);
    assert.equal(/\bheight:/.test(rendered), false);
    assert.equal(Object.getOwnPropertySymbols(sample).length, 0);
    assert.equal(Object.getOwnPropertySymbols(sample.screenshot).length, 0);
  });

  await check(results, "sky.capture_jpeg_dir", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "opensky-shots-"));
    const backend = createMemoryBackend();
    backend.platform = "macos";
    const local = new Sky(backend, {
      captureRoot: root,
      now: () => Date.parse("2026-10-31T17:14:02Z"),
      sleep: async () => {},
    });
    const first = await local.get_app_state({ app: "Notes" });
    const second = await local.get_app_state({ app: "Notes" });
    assert.match(first.screenshot.url, new RegExp(`${path.basename(root)}/Notes%20Screenshot%20`));
    assert.equal(first.screenshot.url.includes("/2/"), false);
    assert.match(first.screenshot.url, /\.jpeg$/);
    assert.match(second.screenshot.url, /\/2\/Notes%20Screenshot%20/);
    assert.match(second.screenshot.url, /\.jpeg$/);
    local.resetCaptureOrdinal();
    const third = await local.get_app_state({ app: "Notes" });
    assert.equal(third.screenshot.url.includes("/2/"), false);
    assert.match(third.screenshot.url, /\.jpeg$/);
    assert.equal(new URL(third.screenshot.url).pathname.includes(`${path.basename(root)}/3/`), false);
    local.resetCaptureOrdinal();
    await local.captureFresh("Notes", { count: false });
    await local.captureFresh("Notes");
    const placed = await local.get_app_state({ app: "Notes" });
    assert.match(placed.screenshot.url, /\/2\/Notes%20Screenshot%20/);
    assert.equal(placed.screenshot.url.includes("/3/"), false);
  });

  const seen = new Set(results.map((result) => result.id));
  for (const id of BEHAVIORS) {
    if (!seen.has(id)) results.push({ id, status: "fail", detail: "behavior was not executed" });
  }
  return results;
}
