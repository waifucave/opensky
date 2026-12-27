// Synthetic payload and coordinate quantization, no screen, driver, pointer or model.
// --jpeg uses the Mac's command-line encoder on these generated pixels only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodePng } from "../src/png.mjs";
import { ScreenView } from "../src/screen-view.mjs";
import { refuseIfBusy } from "./lib.mjs";

refuseIfBusy();
const dir = mkdtempSync(path.join(tmpdir(), "sky-area-"));
const display = { id: 1, x: 0, y: 0, width: 1512, height: 982, scale: process.argv.includes("--1x") ? 1 : 2 };
const view = new ScreenView();

// Same field of tiles, strokes and gradients in display points for every sample.
function pixel(x, y) {
  const tile = (Math.floor(x / 60) + Math.floor(y / 48)) % 2;
  const line = y % 48 < 2 || x % 60 < 2;
  const mark = y % 24 < 11 && x % 8 < 3 && x % 60 > 12;
  if (line) return [40, 50, 60, 255];
  if (mark) return [222, 230, 240, 255];
  return [Math.floor(70 + x % 60), 84 + tile * 50, Math.floor(110 + y % 48), 255];
}

function measure(area) {
  const plan = view.plan([display], display, { area });
  const { width, height } = plan.source.output ?? display;
  const { id } = plan.publish({ width, height, area });
  const point = (x, y) => view.point(id ? [x, y, id] : [x, y]);
  const png = encodePng(width, height, (x, y) => {
    const p = point(x, y);
    return pixel(p.x, p.y);
  });
  const result = { scale: display.scale, area, width, height, png: png.length };
  if (process.argv.includes("--jpeg")) {
    const image = path.join(dir, "tiles.png");
    const jpeg = path.join(dir, "tiles.jpeg");
    writeFileSync(image, png);
    execFileSync("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", "80", image, "--out", jpeg]);
    result.jpeg = statSync(jpeg).size;
  }
  // With integer picture coordinates, how many distinct backing pixels of a 100x100
  // patch can be addressed? This is geometry, not an estimate of a model's hit rate.
  const reached = new Set();
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = point(x, y);
    const dx = Math.round(p.x * display.scale) - 700 * display.scale;
    const dy = Math.round(p.y * display.scale) - 450 * display.scale;
    if (dx >= 0 && dx < 100 && dy >= 0 && dy < 100) reached.add(dy * 100 + dx);
  }
  result.addressableOf10000 = reached.size;
  console.log(result);
  return result;
}

try {
  const full = measure();
  const game = measure([256, 166, 1000, 650]);
  const detail = measure([600, 400, 300, 180]);
  if (display.scale === 2) assert.ok(full.addressableOf10000 < game.addressableOf10000);
  assert.equal(detail.addressableOf10000, 10000);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
