import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { appendCaptureError, windowIsCovered } from "../src/capture-error.mjs";

const primary = "Could not capture this window. ScreenCaptureKit rejected the capture (invalid parameter). Window: layer 0, on-screen, frame 1200x800, sharing none.";
const fallback = "Failed to start stream due to audio/video capture failure";

test("a fallback capture error does not replace the invalid parameter", () => {
  const joined = appendCaptureError(primary, fallback);
  assert.equal(joined.startsWith(primary), true);
  assert.equal(joined.includes("Fallback:"), true);
  assert.equal(joined.includes(fallback), true);
  assert.equal(joined.startsWith(fallback), false);
  assert.equal(appendCaptureError(joined, fallback), joined);
  assert.equal(appendCaptureError("", primary), primary);
  assert.equal(appendCaptureError(primary, "").startsWith("Could not capture this window"), true);
});

test("the mac capture keeps the first ScreenCaptureKit error and crops only that window", () => {
  const source = readFileSync(new URL("../drivers/macos/SkyDriver.swift", import.meta.url), "utf8");
  assert.match(source, /func appendCaptureError/);
  assert.match(source, /Fallback: /);
  assert.match(source, /func windowIsCovered/);
  assert.match(source, /kCGWindowSharingState/);
  assert.match(source, /kCGWindowIsOnscreen/);
  assert.match(source, /window\.isOnScreen/);
  assert.match(source, /func displayCropRect/);
  assert.match(source, /Could not capture this window\. ScreenCaptureKit rejected the capture \(invalid parameter\)/);
  assert.equal(source.includes("CGWindowListCreateImage"), false);
  const filter = source.slice(source.indexOf("func captureDisplayCrop"), source.indexOf("func captureOne"));
  assert.match(filter, /if windowOnly \{[\s\S]*including: \[window\][\s\S]*\} else \{[\s\S]*excludingWindows: \[\]/);
  const body = source.slice(source.indexOf("if let screen, let rect = displayCropRect"));
  const gate = body.indexOf("if !windowIsCovered(wid, rect, cgWindowList())");
  assert.equal(gate > 0, true);
  assert.equal(body.slice(0, gate).includes("facts, false"), false);
  assert.equal(body.slice(gate).includes("facts, false"), true);
  assert.equal(body.slice(0, gate).includes("facts, true"), true);
});

const frame = { x: 100, y: 100, width: 400, height: 300 };

function window(id, onScreen, bounds) {
  return { id, onScreen, frame: bounds };
}

test("a covered window refuses a display-wide crop", () => {
  const target = window(7, true, frame);
  const above = window(3, true, { x: 200, y: 120, width: 80, height: 40 });
  assert.equal(windowIsCovered(7, frame, [above, target]), true);
  assert.equal(windowIsCovered(7, frame, [target, above]), false);
  assert.equal(windowIsCovered(7, frame, [window(3, false, { x: 200, y: 120, width: 80, height: 40 }), target]), false);
  assert.equal(windowIsCovered(7, frame, [window(3, true, { x: 900, y: 900, width: 40, height: 40 }), target]), false);
  assert.equal(windowIsCovered(7, frame, [window(3, true, { x: 500, y: 100, width: 10, height: 20 }), target]), false);
  assert.equal(windowIsCovered(7, frame, [window(3, true, null), target]), true);
  assert.equal(windowIsCovered(7, frame, [window(3, true, { x: 200, y: 120, width: 0, height: 40 }), target]), false);
  assert.equal(windowIsCovered(7, frame, [target]), false);
  assert.equal(windowIsCovered(7, frame, [above]), true);
  assert.equal(windowIsCovered(7, frame, []), true);
});
