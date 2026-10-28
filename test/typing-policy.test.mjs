import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { toMacCombo } from "../src/keys.mjs";
import { producedCharacter } from "../src/layout-keys.mjs";
import { Sky } from "../src/sky.mjs";
import { addressTypePlan, planKeyDelivery, postedTextResult } from "../src/typing-policy.mjs";

const PT = {
  18: { 0: "1", 2: "!" },
  26: { 0: "7", 2: "/" },
  29: { 0: "0", 2: "=" },
  39: { 0: "'", 2: "?" },
  44: { 0: "~", 2: "^" },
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
  assert.equal(addressTypePlan("example.com").confirm, false);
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
  assert.equal(toMacCombo("shift+7").flags.includes("maskShift"), true);
  assert.equal(toMacCombo("shift+7").keys[0].name, "7");
  assert.equal(toMacCombo(sent.at(-2)).keys[0].code, 26);
  assert.equal(toMacCombo("equal").keys[0].name, "equal");
});

test("the mac driver posts key events only to the target pid", () => {
  const source = readFileSync(new URL("../drivers/macos/SkyDriver.swift", import.meta.url), "utf8");
  assert.equal(source.includes("cghidEventTap"), false);
  assert.equal(source.includes("cgSessionEventTap"), false);
  assert.equal(source.includes(".post(tap:"), false);
  assert.match(source, /func mayPostKeyEvents/);
  assert.match(source, /event\.postToPid\(pid\)/);
  assert.match(source, /no_focused_element/);
  assert.match(source, /type_failed/);
});
