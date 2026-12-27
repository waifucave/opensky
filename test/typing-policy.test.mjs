import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { toMacCombo } from "../src/keys.mjs";
import { producedCharacter } from "../src/layout-keys.mjs";
import { Sky } from "../src/sky.mjs";
import { addressTypePlan, calculatorKeyPlan, escapeClearPlan, looksLikeUrl, nonTextKeyPlan, planKeyDelivery, postedTextResult, textEditPlan } from "../src/typing-policy.mjs";

const PT = {
  18: { 0: "1", 2: "!" },
  24: { 0: "+", 2: "*" },
  26: { 0: "7", 2: "/" },
  29: { 0: "0", 2: "=" },
  39: { 0: "'", 2: "?" },
  44: { 0: "-", 2: "_" },
};

test("no focused element in background app -> error, no events posted", () => {
  const plan = planKeyDelivery({
    frontmost: false,
    focusedBelongsToTarget: false,
    focusedSettable: false,
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.error, "no_focused_element");
  assert.deepEqual(plan.events, []);

  const unfocusedText = planKeyDelivery({
    frontmost: false,
    focusedBelongsToTarget: true,
    focusedSettable: false,
  });
  assert.equal(unfocusedText.error, "no_focused_element");
  assert.deepEqual(unfocusedText.events, []);

  const backgroundText = planKeyDelivery({
    frontmost: false,
    focusedBelongsToTarget: true,
    focusedSettable: true,
  });
  assert.equal(backgroundText.ok, true);
  assert.deepEqual(backgroundText.events, []);

  const otherApp = planKeyDelivery({
    frontmost: true,
    focusedBelongsToTarget: false,
    focusedSettable: false,
  });
  assert.equal(otherApp.error, "no_focused_element");
  assert.deepEqual(otherApp.events, []);

  assert.equal(postedTextResult(false).error, "type_failed");
  assert.equal(postedTextResult(false).ok, false);
  assert.equal(postedTextResult(true).ok, true);
});

test("address typing edits the field through accessibility", () => {
  const plan = addressTypePlan("example.com\n");
  assert.equal(plan.post, false);
  assert.equal(plan.method, "ax");
  assert.equal(plan.value, "example.com");
  assert.equal(plan.confirm, true);
  assert.equal(plan.error, null);
  assert.equal(addressTypePlan("example.com").confirm, false);
  assert.equal(addressTypePlan("example.com").method, "ax");
  assert.equal(looksLikeUrl("zz"), false);
  const page = addressTypePlan("zz");
  assert.equal(page.error, "no_focused_element");
  assert.equal(page.method, null);
  assert.equal(page.post, false);
  const focused = addressTypePlan("zz", { addressFocused: true });
  assert.equal(focused.method, "ax");
  assert.equal(focused.error, null);
  const newline = addressTypePlan("zz\n");
  assert.equal(newline.method, "ax");
  assert.equal(newline.confirm, true);
  assert.equal(newline.value, "zz");
});

test("text is inserted at the selection unless the field is empty or fully selected", () => {
  assert.deepEqual(textEditPlan({ value: "", selectionLocation: 0, selectionLength: 0 }), { method: "ax-value", replacesAll: true });
  assert.deepEqual(textEditPlan({ value: "https://example.com", selectionLocation: 0, selectionLength: "https://example.com".length }), {
    method: "ax-value",
    replacesAll: true,
  });
  assert.deepEqual(textEditPlan({ value: "https://example.com", selectionLocation: 8, selectionLength: 0 }), {
    method: "ax-selected-text",
    replacesAll: false,
  });
  assert.equal(textEditPlan({ value: "abc", selectionLocation: 1, selectionLength: 1 }).method, "ax-selected-text");
});

test("escape on a keypad presses all clear", () => {
  assert.deepEqual(escapeClearPlan({ hasAllClear: true, hasEntryClear: true }), { ok: true, presses: ["all-clear"], error: null });
  assert.deepEqual(escapeClearPlan({ hasAllClear: false, hasEntryClear: true }), {
    ok: true,
    presses: ["entry-clear", "all-clear"],
    error: null,
  });
  const missing = escapeClearPlan({ hasAllClear: false, hasEntryClear: false });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, "no_focused_element");
  assert.deepEqual(missing.presses, []);
});

test("background calculator keys press a button and post nothing", () => {
  for (const key of ["7", "plus", "2", "Escape"]) {
    const plan = calculatorKeyPlan({ keypad: true, hasButton: true });
    assert.equal(plan.ok, true, key);
    assert.equal(plan.error, null, key);
    assert.deepEqual(plan.events, [], key);
  }
  const missing = calculatorKeyPlan({ keypad: true, hasButton: false });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, "no_focused_element");
  assert.deepEqual(missing.events, []);
  const notKeypad = calculatorKeyPlan({ keypad: false, hasButton: true });
  assert.equal(notKeypad.error, "no_focused_element");
  assert.deepEqual(notKeypad.events, []);
});

test("non-text keys do not need a value change when focus is not text", () => {
  const page = nonTextKeyPlan({ frontmost: true, focusedBelongsToTarget: true, focusedSettable: false });
  assert.equal(page.ok, true);
  assert.equal(page.error, null);
  assert.deepEqual(page.events, ["postToPid"]);
  const background = nonTextKeyPlan({ frontmost: false, focusedBelongsToTarget: false, focusedSettable: false });
  assert.equal(background.ok, false);
  assert.equal(background.error, "no_focused_element");
  assert.deepEqual(background.events, []);
  const text = nonTextKeyPlan({ frontmost: false, focusedBelongsToTarget: true, focusedSettable: true });
  assert.equal(text.via, "ax");
  assert.deepEqual(text.events, []);
});

test("mac press_key sends the character instead of a US shift rewrite", async () => {
  const sent = [];
  const backend = {
    platform: "macos",
    async ensureApp() {
      return { id: "com.apple.Safari", displayName: "Safari", path: "/Safari", isRunning: true };
    },
    async tree() {
      return {
        app: "com.apple.Safari",
        appName: "Safari",
        windowTitle: "Safari",
        window: { screenX: 0, screenY: 0, width: 80, height: 40 },
        focusedIndex: 0,
        nodes: [
          { index: 0, role: "AXWindow", name: "Safari", value: "", bounds: { x: 0, y: 0, width: 80, height: 40 }, actions: [], states: [], depth: 0, parentIndex: null },
        ],
      };
    },
    async pressKey(args) {
      sent.push(args.key);
    },
  };
  const sky = new Sky(backend, { sleep: async () => {}, now: () => 0 });
  const glyphs = ["?", ":", "\"", "<", ">", "@", "(", ")", "*", "&", "{", "}", "~", "^", "!", "_", "|"];
  for (const glyph of glyphs) {
    await sky.press_key({ app: "Safari", key: glyph });
  }
  await sky.press_key({ app: "Safari", key: "shift+7" });
  await sky.press_key({ app: "Safari", key: "equal" });
  assert.deepEqual(sent.slice(0, glyphs.length), glyphs);
  for (const glyph of glyphs) {
    const combo = toMacCombo(glyph);
    assert.equal(combo.flags.includes("maskShift"), false, glyph);
    assert.equal(combo.keys[0].name, glyph);
    assert.equal(combo.keys.length, 1);
    assert.equal(producedCharacter(glyph, PT).text, glyph);
  }
  assert.equal(producedCharacter("?", PT).text, "?");
  assert.notEqual(producedCharacter("?", PT).text, "/");
  assert.equal(producedCharacter("shift+7", PT).text, "/");
  assert.equal(producedCharacter("shift+slash", PT).text, "_");
  assert.equal(producedCharacter("shift+slash", PT).code, 44);
  assert.notEqual(producedCharacter("shift+slash", PT).text, "/");
  assert.equal(producedCharacter("shift+equal", PT).text, "*");
  assert.notEqual(producedCharacter("shift+equal", PT).text, "=");
  assert.equal(producedCharacter("question", PT).text, "?");
  assert.equal(producedCharacter("exclam", PT).text, "!");
  assert.equal(producedCharacter("colon", PT).text, ":");
  assert.equal(producedCharacter("at", PT).text, "@");
  assert.equal(toMacCombo("shift+7").flags.includes("maskShift"), true);
  assert.equal(toMacCombo("shift+7").keys[0].name, "7");
  assert.equal(toMacCombo(sent.at(-2)).keys[0].code, 26);
  assert.equal(toMacCombo("equal").keys[0].name, "equal");
});

test("the mac driver posts key events only to the target pid", () => {
  const source = readFileSync(new URL("../drivers/macos/SkyDriver.swift", import.meta.url), "utf8");
  // Work in an attached app never goes through the person's own mouse and keyboard. Only foreground mode does,
  // in one function, reached from its own section and from one command.
  const start = source.indexOf("// MARK: - Foreground mode");
  const end = source.indexOf("func handle(_ message", start);
  assert.ok(start > 0 && end > start);
  const attached = source.slice(0, start) + source.slice(end);
  assert.equal(attached.includes("cghidEventTap"), false);
  assert.equal(attached.includes(".post(tap:"), false);
  assert.equal(source.includes("cgSessionEventTap"), false);
  assert.equal(source.split(".post(tap:").length - 1, 1);
  for (const name of ["postForeground(", "foregroundMouse(", "foregroundType(", "holdingKeys("]) assert.equal(attached.includes(name), false, name);
  assert.deepEqual(attached.match(/case "[a-z_]+":\n(?=\s+try screenInput\()/g), ['case "screen_input":\n']);
  assert.equal(attached.split("screenInput(").length - 1, 1);
  assert.match(source, /func mayPostKeyEvents/);
  assert.match(source, /event\.postToPid\(pid\)/);
  assert.match(source, /no_focused_element/);
  assert.match(source, /type_failed/);
  assert.match(source, /func pressKeypadKey/);
  assert.match(source, /func looksLikeUrl/);
  assert.match(source, /isTextEntry\(focused\)/);
  assert.match(source, /func pressAllClear/);
  assert.match(source, /AX\.selectedText as CFString/);
  assert.match(source, /isTextEntry\(element\)/);
  assert.match(source, /ScreenCaptureKit rejected the capture \(invalid parameter\)/);
});
