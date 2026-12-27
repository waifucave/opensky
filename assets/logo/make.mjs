// Makes every file that shows OpenSky's logo in this repository from drawing.mjs:
//   node assets/logo/make.mjs            write them
//   node assets/logo/make.mjs --check    write nothing; fail if one isn't what would be written
//   node assets/logo/make.mjs --out <dir>  write them into another folder
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { difference, icns, macIcon, paint, png, scaled, sky, unicns, unpng } from "./drawing.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The logo in the middle of a wide sky, for the page's preview on other sites (1280 x 640, as GitHub asks). */
function social() {
  const W = 2560, H = 1280, side = (W - H) / 2;
  const middle = paint(H, H / 2, { tile: false, behind: (u, v) => sky((side + u * H) / W, v) }).data, data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const p = (y * W + x) * 4, inside = x >= side && x < side + H, from = (y * H + x - side) * 4;
      data.set(inside ? middle.subarray(from, from + 4) : [...sky((x + 0.5) / W, (y + 0.5) / H), 255], p);
    }
  }
  return scaled({ width: W, height: H, data }, W / 2, H / 2);
}

/** Each file, and the pictures in it. */
export const FILES = {
  "assets/logo/opensky.png": () => scaled(paint(1024, 256), 256),
  "assets/logo/social.png": social,
  "assets/logo/helper.icns": macIcon,
};

/** What a computer's own way of rounding may change in a picture. */
const NEAR = 3;

/** Why a file isn't the drawing's, or undefined when it is. */
export function wrong(name, base = root) {
  const make = FILES[name];
  try {
    const file = readFileSync(path.join(base, name));
    if (!name.endsWith(".icns")) return difference(unpng(file), make()) <= NEAR ? undefined : `${name} is another picture`;
    const held = unicns(file), wants = unicns(icns(make));
    if (Object.keys(held).join() !== Object.keys(wants).join()) return `${name} has the sizes ${Object.keys(held)}`;
    const other = Object.keys(wants).filter((kind) => difference(held[kind], wants[kind]) > NEAR);
    return other.length === 0 ? undefined : `${name} has another picture in ${other}`;
  } catch (error) {
    return `${name}: ${error.message}`;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--out"), out = at > 0 ? path.resolve(process.argv[at + 1]) : root;
  if (process.argv.includes("--check")) {
    const problems = Object.keys(FILES).map((name) => wrong(name)).filter(Boolean);
    if (problems.length > 0) {
      console.error(`${problems.join("\n")}\nRun node assets/logo/make.mjs`);
      process.exit(1);
    }
    console.log(`${Object.keys(FILES).length} files are the drawing's`);
  } else {
    for (const [name, make] of Object.entries(FILES)) {
      const file = path.join(out, name), bytes = name.endsWith(".icns") ? icns(make) : png(make());
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, bytes);
      console.log(`${file} (${bytes.length} bytes)`);
    }
  }
}
