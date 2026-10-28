import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { appendCaptureError } from "../src/capture-error.mjs";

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

test("the mac capture keeps the first ScreenCaptureKit error and can crop the display", () => {
  const source = readFileSync(new URL("../drivers/macos/SkyDriver.swift", import.meta.url), "utf8");
  assert.match(source, /func appendCaptureError/);
  assert.match(source, /Fallback: /);
  assert.match(source, /excludingWindows: \[\]/);
  assert.match(source, /kCGWindowSharingState/);
  assert.match(source, /window\.isOnScreen/);
  assert.match(source, /func displayCropRect/);
  assert.equal(source.includes("CGWindowListCreateImage"), false);
});
