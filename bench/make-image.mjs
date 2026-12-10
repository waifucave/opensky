// Writes a 1920×1080 PNG that looks roughly like a window: flat panels, a sidebar, rows of
// small "glyph" blocks and a little noise, so a JPEG of it is not trivially small.
// On a Mac, convert it with the system encoder at the helper's quality (0.80):
//   node bench/make-image.mjs <out.png>
//   sips -s format jpeg -s formatOptions 80 <out.png> --out <out.jpeg>
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const width = 1920;
const height = 1080;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function windowLikePng() {
  let seed = 7;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    const textRow = y > 60 && (y % 28) > 8 && (y % 28) < 22;
    for (let x = 0; x < width; x += 1) {
      let r = 246;
      let g = 246;
      let b = 248;
      if (y < 52) { r = 232; g = 232; b = 236; }
      else if (x < 260) { r = 236; g = 238; b = 242; }
      if (textRow && ((x > 280 && x < 1800) || (x > 20 && x < 220))) {
        const word = Math.floor(x / 9) % 11 < 8;
        if (word && rand() < 0.55) { r = 40 + rand() * 40; g = r; b = r + 10; }
      }
      if (y > 300 && y < 700 && x > 1300 && x < 1800) {
        r = 80 + (x - 1300) / 4; g = 120 + (y - 300) / 4; b = 200;
      }
      const noise = (rand() - 0.5) * 6;
      raw[row + 1 + x * 3] = Math.max(0, Math.min(255, r + noise));
      raw[row + 2 + x * 3] = Math.max(0, Math.min(255, g + noise));
      raw[row + 3 + x * 3] = Math.max(0, Math.min(255, b + noise));
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

if (process.argv[2]) {
  writeFileSync(process.argv[2], windowLikePng());
  console.log(`wrote ${process.argv[2]} ${width}x${height}`);
}
