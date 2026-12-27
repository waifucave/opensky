// The logo's files are what the drawing makes, and the helper wears it without being another app to macOS.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { FILES, wrong } from "../assets/logo/make.mjs";
import { ICNS, unicns } from "../assets/logo/drawing.mjs";
import { HELPER_ICON, infoPlist } from "../scripts/build-helper.mjs";

for (const name of Object.keys(FILES)) {
  test(`${name} is the drawing's`, { timeout: 120_000 }, () => assert.equal(wrong(name), undefined));
}

test("the helper's icon has every size macOS asks for, each clear around the tile", { timeout: 60_000 }, () => {
  assert.ok(existsSync(HELPER_ICON));
  const held = unicns(readFileSync(HELPER_ICON));
  assert.deepEqual(Object.entries(held).map(([kind, picture]) => [kind, picture.width]), ICNS);
  for (const [kind, { width, data }] of Object.entries(held)) {
    const alpha = (x, y) => data[(y * width + x) * 4 + 3];
    // Scaling leaves at most a trace there that no screen shows.
    assert.ok(alpha(0, 0) <= 1 && alpha(width / 2, Math.floor(width / 40)) <= 1, kind);
    assert.equal(alpha(width / 2, width / 2), 255, kind);
  }
});

test("the icon adds one line to the helper's Info.plist and changes nothing else in it", () => {
  const app = { bundleId: "com.example.helper", name: "Helper", version: "1.0.0" };
  const line = "\n  <key>CFBundleIconFile</key><string>icon</string>";
  assert.ok(!infoPlist(app).includes("CFBundleIconFile"));
  assert.equal(infoPlist({ ...app, icon: true }).replace(line, ""), infoPlist(app));
});
