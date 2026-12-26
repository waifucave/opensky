import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { appendCaptureError, coveredCropMessage, isIgnoredCover, isStageManagerThumbnail, parkedWindow, settleCapture, windowCoverage, windowIsCovered } from "../src/capture-error.mjs";

const primary = "Could not capture this window. ScreenCaptureKit rejected the capture (invalid parameter). Window: layer 0, on-screen, frame 1200x800, sharing none.";
const fallback = "Failed to start stream due to audio/video capture failure";

test("a covered window appends its reason onto an existing ScreenCaptureKit rejection", () => {
  const covered = "The window is covered by another window.";
  const unknown = "Could not determine whether the window is covered.";
  const joined = appendCaptureError(primary, covered);
  assert.equal(joined.startsWith(primary), true);
  assert.equal(joined.includes(`Fallback: ${covered}`), true);
  assert.equal(joined.startsWith(covered), false);
  assert.equal(appendCaptureError("", covered), covered);
  assert.equal(appendCaptureError(primary, unknown).endsWith(unknown), true);
  assert.equal(appendCaptureError(joined, covered), joined);
  const long = "R".repeat(280);
  const fitted = appendCaptureError(long, covered);
  assert.equal(fitted.endsWith(`Fallback: ${covered}`), true);
  assert.equal(fitted.includes(covered), true);
  assert.equal(fitted.length, 300);
  const both = appendCaptureError(fitted, unknown);
  assert.equal(both.includes(`Fallback: ${covered}`), true);
  assert.equal(both.endsWith(`Fallback: ${unknown}`), true);
});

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
  assert.match(source, /dlsym\(dlopen\(nil, RTLD_NOW\), "CGWindowListCreateImage"\)/);
  assert.match(source, /1 << 3/);
  assert.match(source, /\(1 << 0\) \| \(1 << 3\)/);
  assert.equal(source.includes("CGWindowListCreateImage("), false);
  const filter = source.slice(source.indexOf("func captureDisplayCrop"), source.indexOf("func captureOne"));
  assert.match(filter, /if windowOnly \{[\s\S]*including: \[window\][\s\S]*\} else \{[\s\S]*excludingWindows: try await signWindows\(\)/);
  assert.match(source, /func signWindows\(\)[\s\S]*let numbers = pill\.numbers \+ pointers\.numbers/);
  assert.match(source, /optionOnScreenAboveWindow/);
  assert.match(source, /kCGWindowLayer/);
  const body = source.slice(source.indexOf("let cropSource"));
  const gate = body.indexOf("if coverage == \"clear\"");
  assert.equal(gate > 0, true);
  assert.equal(body.slice(0, gate).includes("facts, false"), false);
  assert.equal(body.slice(gate).includes("facts, false"), true);
  assert.equal(body.slice(0, gate).includes("facts, true"), true);
  assert.match(source, /The window is covered by another window\./);
  assert.match(source, /Could not determine whether the window is covered\./);
  assert.match(source, /chatgpt computer use/);
  assert.match(source, /name == "software cursor"/);
  assert.match(source, /windowmanager/);
  assert.equal(source.includes("stage manager"), false);
  assert.match(source, /white-space:pre/);
  const capture = source.slice(source.indexOf("func captureIndependentWindow"), source.indexOf("func screenshotError"));
  assert.equal(capture.includes("The window is not visible."), false);
  assert.match(capture, /desktopIndependentWindow|captureOne\(window/);
  const shot = source.slice(source.indexOf("func screenshot("), source.indexOf("func framesDiffer"));
  assert.equal(shot.includes("setMinimized"), false);
  assert.equal(shot.includes("AXRaise"), false);
  assert.equal(shot.includes("AXMinimized"), false);
  assert.match(capture, /let parked = onScreenStrip/);
  assert.match(capture, /if sidebar && !parked/);
  const coveredAppend = capture.indexOf("appendCaptureError(box.message, blockedCrop)");
  assert.equal(coveredAppend > 0, true);
  assert.match(source, /box\.message = appendCaptureError\(box\.message, blockedCrop\)/);
  assert.equal(source.includes('box.message = blockedCrop ?? "The window image is blank."'), false);
  assert.match(source, /if box\.message == nil \{ box\.message = "The window image is blank\." \}/);
  assert.match(source, /box\.data = nil/);
  const refused = body.slice(body.indexOf("} else {"));
  assert.equal(refused.includes("facts, false"), false);
  assert.match(refused, /blockedCrop = coveredCropMessage/);
});

const frame = { x: 100, y: 100, width: 400, height: 300 };

function window(id, bounds, layer = 0) {
  return { id, onScreen: true, frame: bounds, layer };
}

test("a covered window refuses a display-wide crop", () => {
  const above = window(3, { x: 200, y: 120, width: 80, height: 40 });
  const clear = { above: [], onScreen: [window(7, frame, 0)], targetLayer: 0 };
  const overlapping = { above: [above], onScreen: [window(7, frame, 0), above], targetLayer: 0 };
  const panel = {
    above: [],
    onScreen: [window(7, frame, 0), window(9, { x: 180, y: 140, width: 120, height: 80 }, 8)],
    targetLayer: 0,
  };
  const behind = {
    above: [],
    onScreen: [window(7, frame, 0), window(4, { x: 200, y: 120, width: 80, height: 40 }, 0)],
    targetLayer: 0,
  };
  assert.equal(windowCoverage(7, frame, overlapping), "covered");
  assert.equal(windowCoverage(7, frame, panel), "covered");
  assert.equal(windowCoverage(7, frame, behind), "clear");
  assert.equal(windowCoverage(7, frame, clear), "clear");
  assert.equal(windowCoverage(7, frame, { above: null, targetLayer: 0 }), "unknown");
  assert.equal(windowCoverage(7, frame, { above: [], targetLayer: null }), "unknown");
  assert.equal(windowCoverage(7, frame, { above: [window(3, null)], targetLayer: 0 }), "unknown");
  assert.equal(windowCoverage(7, frame, {
    above: [],
    onScreen: [window(7, frame, 0), { id: 9, onScreen: true, frame: null, layer: 8 }],
    targetLayer: 0,
  }), "unknown");
  assert.equal(windowIsCovered(7, frame, panel), true);
  assert.equal(windowIsCovered(7, frame, clear), false);
  assert.equal(coveredCropMessage("covered"), "The window is covered by another window.");
  assert.equal(coveredCropMessage("unknown"), "Could not determine whether the window is covered.");
  assert.equal(coveredCropMessage("clear"), null);
  const screen = { x: 0, y: 0, width: 2000, height: 1200 };
  const dock = { id: 2, owner: "Dock", name: "Dock", frame: screen, layer: 20 };
  const menubar = { id: 4, owner: "Window Server", name: "Menubar", frame: { x: 0, y: 0, width: 2000, height: 24 }, layer: 24 };
  const cursor = { id: 5, owner: "Window Server", name: "Cursor", frame: { x: 10, y: 10, width: 20, height: 20 }, layer: 25 };
  const control = { id: 6, owner: "Control Center", name: "WiFi", frame: { x: 120, y: 110, width: 40, height: 40 }, layer: 25 };
  const colors = { id: 9, owner: "TextEdit", name: "Colors", frame: { x: 180, y: 140, width: 120, height: 80 }, layer: 8, app: true };
  assert.equal(isIgnoredCover(dock, frame), true);
  assert.equal(isIgnoredCover(menubar, frame), true);
  assert.equal(isIgnoredCover(cursor, frame), true);
  assert.equal(isIgnoredCover(control, frame), true);
  assert.equal(isIgnoredCover(colors, frame), false);
  assert.equal(windowCoverage(7, frame, {
    above: [dock, menubar, cursor, control],
    onScreen: [window(7, frame, 0), dock, menubar, cursor, control],
    targetLayer: 0,
  }), "clear");
  assert.equal(windowCoverage(7, frame, {
    above: [colors],
    onScreen: [window(7, frame, 0), colors],
    targetLayer: 0,
  }), "covered");
  assert.equal(isStageManagerThumbnail(91, 102, 800, 600), true);
  assert.equal(isStageManagerThumbnail(400, 300, 400, 300), false);
  assert.equal(parkedWindow(64, 127, 610, 860), true);
  assert.equal(parkedWindow(610, 860, 610, 860), false);
  const software = { id: 11, owner: "ChatGPT Computer Use", name: "Software Cursor", frame: { x: 120, y: 140, width: 24, height: 24 }, layer: 25 };
  const stage = { id: 12, owner: "WindowManager", name: "Overlay", frame: screen, layer: 20 };
  const titledCursor = { id: 14, owner: "TextEdit", name: "Software Cursor", frame: { x: 180, y: 140, width: 200, height: 120 }, layer: 0 };
  const titledStage = { id: 15, owner: "TextEdit", name: "My Stage Manager notes", frame: { x: 160, y: 130, width: 220, height: 140 }, layer: 0 };
  assert.equal(isIgnoredCover(software, frame), true);
  assert.equal(isIgnoredCover(stage, frame), true);
  assert.equal(isIgnoredCover(titledCursor, frame), false);
  assert.equal(isIgnoredCover(titledStage, frame), false);
  assert.equal(windowCoverage(7, frame, {
    above: [software, stage],
    onScreen: [window(7, frame, 0), software, stage],
    targetLayer: 0,
  }), "clear");
  assert.equal(windowCoverage(7, frame, {
    above: [titledCursor],
    onScreen: [window(7, frame, 0), titledCursor],
    targetLayer: 0,
  }), "covered");
  assert.equal(windowCoverage(7, frame, {
    above: [titledStage],
    onScreen: [window(7, frame, 0), titledStage],
    targetLayer: 0,
  }), "covered");
  const parked = { data: null, error: "The window is not visible.", width: 610, height: 860 };
  const upscaled = { data: "jpeg", error: null, width: 610, height: 860 };
  const covered = { data: null, error: "The window is covered by another window.", width: 610, height: 860 };
  assert.deepEqual(settleCapture(parked, upscaled), parked);
  assert.deepEqual(settleCapture(parked, covered), parked);
  assert.equal(settleCapture({ data: null, error: "Could not capture this window." }, upscaled), upscaled);
});
