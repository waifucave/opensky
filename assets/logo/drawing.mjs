// OpenSky's logo, painted from curves: an arrow of blue glass on a sky. All light is computed; there is no picture behind it.
// This file is the one source. waifucave/moss keeps a copy of it, byte for byte (assets/brand/opensky/drawing.mjs): change it here,
// copy it there, and run make.mjs in both.
//
//   paint(size, target)  the picture, `size` pixels a side, drawn to be read at `target` pixels (small ones get a larger, plainer arrow)
//   the rest              what the scripts that make files need: scaling, PNG and .icns, written and read
import { deflateSync, inflateSync } from "node:zlib";

// The outline, y down.
const OUTLINE =
  "7.874,-1.519 96.092,29.133 96.7634,29.389 97.4184,29.6848 98.0544,30.0193 98.6693,30.3912 99.2608,30.7992 99.8268,31.242 " +
  "100.3653,31.7178 100.8744,32.225 101.3522,32.7617 101.797,33.3261 102.2072,33.9162 102.5814,34.5297 102.9182,35.1645 " +
  "103.2164,35.8183 103.4749,36.4888 103.6928,37.1736 103.8693,37.8701 104.0038,38.5761 104.0959,39.2887 104.1451,40.0057 " +
  "104.1513,40.7243 104.1144,41.4419 104.0347,42.1561 103.9124,42.8642 103.7479,43.5637 103.5419,44.2522 103.295,44.927 " +
  "103.0081,45.5859 102.6823,46.2264 102.3188,46.8463 101.9188,47.4433 101.4838,48.0153 101.0153,48.5602 100.5151,49.0761 " +
  "99.9849,49.5611 99.4266,50.0136 98.8422,50.4318 98.2338,50.8143 97.6036,51.1596 96.9539,51.4667 96.287,51.7342 95.6052,51.9614 " +
  "94.9111,52.1474 94.2071,52.2915 93.4957,52.3932 92.7795,52.4521 92.0611,52.4681 91.343,52.441 49.677,49.619 49.4489,49.6073 " +
  "49.2205,49.6031 48.9921,49.6063 48.7639,49.617 48.5362,49.6351 48.3093,49.6606 48.0832,49.6935 47.8584,49.7338 47.635,49.7814 " +
  "47.4132,49.8362 47.1934,49.8983 46.9757,49.9675 46.7604,50.0438 46.5477,50.127 46.3378,50.2171 46.131,50.3141 45.9275,50.4177 " +
  "45.7274,50.528 45.531,50.6446 45.3386,50.7677 45.1503,50.8969 44.9662,51.0323 44.7867,51.1735 44.6119,51.3206 44.442,51.4732 " +
  "44.2772,51.6314 44.1176,51.7948 43.9635,51.9633 43.8149,52.1368 43.672,52.315 43.5351,52.4978 43.4041,52.685 43.2794,52.8764 " +
  "43.161,53.0717 43.049,53.2708 42.9435,53.4734 42.8447,53.6793 42.7527,53.8884 42.6676,54.1004 42.5894,54.315 42.5183,54.532 " +
  "42.4543,54.7513 42.3974,54.9725 42.3479,55.1955 42.3056,55.42 42.2707,55.6457 42.2431,55.8725 42.223,56.1 39.218,97.753 " +
  "39.1449,98.4679 39.0291,99.1771 38.871,99.8781 38.6713,100.5683 38.4306,101.2454 38.1498,101.9069 37.83,102.5504 " +
  "37.4722,103.1736 37.0777,103.7742 36.648,104.3502 36.1846,104.8994 35.6891,105.4198 35.1634,105.9097 34.6093,106.3673 " +
  "34.0288,106.7908 33.424,107.1789 32.797,107.53 32.1502,107.843 31.4858,108.1167 30.8061,108.3502 30.1138,108.5426 " +
  "29.4111,108.6931 28.7007,108.8014 27.9851,108.8669 27.2669,108.8895 26.5486,108.8691 25.8328,108.8056 25.1221,108.6995 " +
  "24.419,108.551 23.7261,108.3607 23.0458,108.1293 22.3806,107.8575 21.7328,107.5464 21.1048,107.1971 20.4988,106.8109 " +
  "19.9171,106.3891 19.3616,105.9332 18.8345,105.4448 18.3375,104.9258 17.8724,104.378 17.441,103.8033 17.0447,103.2039 " +
  "16.6851,102.5817 16.3633,101.9392 16.0806,101.2786 15.8379,100.6022 15.6361,99.9125 15.476,99.212 -2.6,7.586 -2.6602,7.2413 " +
  "-2.7052,6.8942 -2.7351,6.5456 -2.7496,6.1959 -2.7489,5.846 -2.7328,5.4964 -2.7015,5.1478 -2.655,4.801 -2.5933,4.4565 " +
  "-2.5167,4.1151 -2.4251,3.7773 -2.3189,3.4438 -2.1982,3.1154 -2.0633,2.7925 -1.9143,2.4758 -1.7517,2.1659 -1.5757,1.8635 " +
  "-1.3866,1.569 -1.1848,1.2831 -0.9707,1.0063 -0.7447,0.7391 -0.5072,0.4821 -0.2587,0.2357 0.0003,0.0004 0.2694,-0.2234 " +
  "0.548,-0.4352 0.8356,-0.6346 1.1316,-0.8212 1.4355,-0.9947 1.7467,-1.1547 2.0646,-1.301 2.3886,-1.4332 2.7181,-1.5512 " +
  "3.0524,-1.6546 3.391,-1.7433 3.733,-1.8171 4.078,-1.8759 4.4252,-1.9195 4.774,-1.9479 5.1237,-1.961 5.4737,-1.9588 " +
  "5.8232,-1.9413 6.1716,-1.9086 6.5183,-1.8606 6.8625,-1.7976 7.2036,-1.7195 7.541,-1.6266";

/** Where the arrow stands on the tile, and its height, as parts of the tile. */
const PLACE = { height: 0.535, x: 0.507, y: 0.507 };

const sat = (x) => Math.min(1, Math.max(0, x));
const smooth = (a, b, x) => { const t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const gauss = (t) => Math.exp(-t * t);
const pool = (x, y, cx, cy, dx, dy) => { const a = (x - cx) / dx, b = (y - cy) / dy; return Math.exp(-a * a - b * b); };
const mix = (a, b, t) => a + (b - a) * t;
const blend = (a, b, t) => { t = sat(t); a[0] += t * (b[0] - a[0]); a[1] += t * (b[1] - a[1]); a[2] += t * (b[2] - a[2]); return a; };
const stops = (a, t) => { t = sat(t) * (a.length - 1); const k = Math.min(a.length - 2, t | 0); return blend(a[k].slice(), a[k + 1], t - k); };
const WHITE = [255, 255, 255], ICE = [224, 255, 255];

// The distance to the outline (inside is positive), in arrow heights. The segments are sorted into a grid by how near they can be.
const shape = (() => {
  const all = OUTLINE.split(" ").map((p) => p.split(",").map(Number));
  const xs = all.map((p) => p[0]), ys = all.map((p) => p[1]);
  const x0 = Math.min(...xs), y0 = Math.min(...ys), h = Math.max(...ys) - y0, w = (Math.max(...xs) - x0) / h;
  const points = all.map(([x, y]) => [(x - x0) / h, (y - y0) / h]);
  const edges = points.map(([a, b], i) => {
    const q = points[(i + 1) % points.length], u = q[0] - a, v = q[1] - b;
    return { a, b, u, v, inv: 1 / (u * u + v * v) };
  });
  const G = 56, D = 0.24, unit = (1 + 2 * D) / G, grid = new Array(G * G);
  const square = (e, x, y) => { const a = x - e.a, b = y - e.b, t = sat((a * e.u + b * e.v) * e.inv); return (a - t * e.u) ** 2 + (b - t * e.v) ** 2; };
  for (let i = 0; i < G * G; i++) {
    const x = (i % G + 0.5) * unit - D, y = ((i / G | 0) + 0.5) * unit - D;
    let near = 1e6;
    for (const e of edges) near = Math.min(near, square(e, x, y));
    const far = (Math.sqrt(near) + unit * 1.415) ** 2;
    grid[i] = edges.filter((e) => square(e, x, y) < far);
  }
  const distance = (x, y) => {
    const gx = Math.floor((x + D) / unit), gy = Math.floor((y + D) / unit);
    if (gx < 0 || gy < 0 || gx >= G || gy >= G) return -1;
    let min = 1e6, sign = 1;
    for (const e of grid[gx + G * gy]) {
      const a = x - e.a, b = y - e.b, t = sat((a * e.u + b * e.v) * e.inv), u = a - t * e.u, v = b - t * e.v, s = u * u + v * v;
      if (s < min) { min = s; sign = e.u * b - e.v * a > 0 ? 1 : -1; }
    }
    return sign * Math.sqrt(min);
  };
  return { distance, w };
})();

const SKY = [[12, 100, 232], [44, 155, 255], [96, 198, 255], [119, 218, 255], [153, 239, 255]];
/** The sky at a place on the tile (0 to 1, from the top left). */
function sky(x, y) {
  const out = stops(SKY, 0.08 + 0.91 * y + 0.20 * x);
  blend(out, [202, 246, 255], 0.65 * pool(x, y, 0.92, 0.4, 0.54, 0.67));
  blend(out, [26, 202, 255], 0.64 * pool(x, y, -0.15, 0.84, 0.42, 0.49));
  return blend(out, [15, 107, 255], 0.40 * pool(x, y, 0.36, -0.04, 0.45, 0.32));
}

const GLASS = [[0, 92, 217], [0, 72, 194], [1, 39, 164], [9, 9, 107], [0, 27, 105]];
/** The glass at a place on the arrow; `edge` is how far inside the outline it is, `soft`, `nx`, `ny` the same made round. */
function glass(x, y, edge, soft, nx, ny, small) {
  // How it faces the light above, and the lower light behind it.
  const key = -0.50 * nx - 0.866 * ny, back = 0.19 * nx + 0.982 * ny;
  const d = mix(edge, soft, smooth(0.006, 0.036, edge)), facing = sat(0.5 + 0.5 * key), side = sat(0.5 + 0.5 * back);
  const c = stops(GLASS, 0.13 * x + 0.87 * y + 0.04);
  blend(c, [0, 215, 255], 0.71 * pool(x, y, 0.58, 0.087, 0.52, 0.32));
  blend(c, [1, 7, 90], 0.59 * pool(x, y, 0.38, 0.71, 0.29, 0.26));
  blend(c, [19, 99, 255], 0.85 * pool(x, y, -0.01, 0.81, 0.24, 0.25));
  blend(c, [68, 224, 255], 0.72 * gauss((d - 0.023) / 0.079) * (0.15 + 0.85 * facing));
  blend(c, [53, 158, 255], 0.63 * gauss((d - 0.023) / 0.052) * (0.18 + 0.82 * side));
  if (small > 0) {
    blend(c, [3, 25, 134], small * 0.44);
    blend(c, [6, 21, 100], 0.28 * small);
  }
  // The shine along the rim.
  const glint = Math.pow(facing, 4) * (0.57 + 0.43 * Math.cos(8 * x + 7 * y - 0.3) ** 2);
  const low = Math.pow(side, 3) * (0.5 + 0.5 * Math.cos(8 * x - 6 * y + 0.55) ** 2);
  const D = edge / (0.82 + 0.58 * glint + 0.52 * low);
  blend(c, [125, 238, 255], (0.26 + 0.52 * glint + 0.36 * low) * gauss((D - 0.022) / 0.031));
  blend(c, [234, 255, 255], (0.53 + 0.59 * glint + 0.57 * low) * gauss((D - 0.018) / 0.013));
  blend(c, ICE, (0.47 + 0.72 * glint + 0.34 * low) * gauss((D - 0.010) / 0.006));
  blend(c, [0, 38, 151], (0.78 - 0.33 * facing) * gauss((edge - 0.004) / 0.004));
  blend(c, WHITE, (0.35 + 0.56 * facing + 0.32 * low) * gauss((edge - 0.008) / 0.003));
  blend(c, WHITE, 0.92 * gauss((edge - 0.018) / 0.009) * glint);
  return blend(c, WHITE, (0.24 + 0.56 * facing + 0.2 * low) * gauss((edge - 0.001) / 0.0019));
}

/** Three passes of a box, which come close to a Gaussian. */
function blur(src, N, r) {
  const a = src.slice(), b = new Float32Array(src.length);
  for (const more of [-0.6, 0, 0.4]) {
    const v = Math.max(Math.round(r + more), 1), den = 2 * v + 1;
    for (let i = 0; i < N * N; i += N) {
      let sum = a[i] * v;
      for (let j = 0; j <= v; j++) sum += a[i + j];
      for (let j = 0; j < N; j++) { b[i + j] = sum / den; sum += a[i + Math.min(N - 1, j + v + 1)] - a[i + Math.max(0, j - v)]; }
    }
    for (let i = 0; i < N; i++) {
      let sum = b[i] * v;
      for (let j = 0; j <= v; j++) sum += b[i + j * N];
      for (let j = 0; j < N; j++) { a[i + j * N] = sum / den; sum += b[i + Math.min(N - 1, j + v + 1) * N] - b[i + Math.max(0, j - v) * N]; }
    }
  }
  return a;
}

/** The logo: RGBA, `size` pixels a side. `tile`: with the tile's own round corners, else to the edges (for a shape that is cut from it).
 *  `behind`: another place on the sky for each point, for a picture whose sky is wider than the logo. */
export function paint(size, target = size, { tile = true, behind = sky } = {}) {
  const data = new Uint8ClampedArray(size * size * 4), L = size * size;
  const small = smooth(94, 16, target), height = PLACE.height + 0.056 * small, z = size * height, fine = 0.63 / z;
  const left = PLACE.x - shape.w * height / 2, top = PLACE.y - height / 2;
  const near = new Float32Array(L), mask = new Float32Array(L);
  for (let j = 0, k = 0; j < size; j++) for (let l = 0; l < size; l++, k++) {
    const d = shape.distance(((l + 0.5) / size - left) / height, ((j + 0.5) / size - top) / height);
    near[k] = Math.max(-0.1, d);
    mask[k] = sat(0.5 + d * z);
  }
  const soft = blur(near, size, z * 0.026), close = blur(mask, size, z * 0.027), air = blur(mask, size, z * 0.068);
  const closeAt = Math.round(0.045 * z * 0.37) * size + Math.round(0.002 * z), airAt = Math.round(0.045 * z) * size + Math.round(0.009 * z);
  let seed = 910782;
  for (let j = 0, p = 0; j < size; j++) for (let l = 0; l < size; l++, p++) {
    const u = (l + 0.5) / size, v = (j + 0.5) / size;
    let cover = 1;
    if (tile) {
      const X = Math.abs(2 * u - 1), Y = Math.abs(2 * v - 1);
      cover = sat(0.5 + (1 - (X ** 4.75 + Y ** 4.75) ** (1 / 4.75)) * size * 0.5);
      if (cover <= 0) continue;
    }
    const c = behind(u, v).slice(), d = near[p];
    const nx = (soft[p - 1] - soft[p + 1]) * (z * 0.5) || 0, ny = (soft[p - size] - soft[p + size]) * (z * 0.5) || 0;
    // The light that falls past the glass, and its shadow on the sky.
    blend(c, [226, 255, 255], 0.27 * gauss(d / 0.081) * smooth(-0.1, 0, d) * sat(0.4 - 0.56 * nx - 0.6 * ny));
    blend(c, [5, 64, 204], 0.43 * (air[p - airAt] || 0));
    blend(c, [2, 34, 168], 0.29 * (1 - small * 0.65) * (close[p - closeAt] || 0));
    blend(c, [131, 252, 255], 0.24 * gauss((d + 0.014) / 0.022) * sat(ny));
    if (d >= -fine) blend(c, glass((u - left) / height, (v - top) / height, d, soft[p] + 0.001, nx, ny, small), smooth(-fine, fine, d));
    // A grain nobody sees keeps the large ones free of steps in the sky.
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    const grain = (seed / 4294967296) * (target > 256 ? 1.7 : 0), k = p * 4;
    data[k] = c[0] + grain; data[k + 1] = c[1] + grain; data[k + 2] = c[2] + grain; data[k + 3] = 255 * cover;
  }
  return { width: size, height: size, data };
}

/** The sky alone, for what lies around the logo. */
export { sky };

/** Made smaller (Lanczos over three lobes, colours weighted by how much they cover). */
export function scaled(from, width, height = width) {
  const lanczos = (x) => { x = Math.abs(x); if (x >= 3) return 0; if (x < 1e-8) return 1; const a = Math.PI * x; return 3 * Math.sin(a) * Math.sin(a / 3) / (a * a); };
  const weights = (n, to) => Array.from({ length: to }, (_, i) => {
    const step = n / to, wide = Math.max(1, step), at = (i + 0.5) * step, first = Math.max(0, Math.trunc(at - 3 * wide + 0.5)), last = Math.min(n, Math.trunc(at + 3 * wide + 0.5));
    const w = Array.from({ length: last - first }, (_, k) => lanczos((first + k + 0.5 - at) / wide)), sum = w.reduce((a, b) => a + b, 0);
    return { first, w: w.map((x) => x / sum) };
  });
  if (from.width === width && from.height === height) return from;
  const mid = new Float32Array(width * from.height * 4), data = new Uint8ClampedArray(width * height * 4);
  const across = weights(from.width, width), down = weights(from.height, height);
  for (let y = 0; y < from.height; y++) for (let x = 0; x < width; x++) {
    const { first, w } = across[x], sum = [0, 0, 0, 0];
    for (let k = 0; k < w.length; k++) {
      const p = (y * from.width + first + k) * 4, a = from.data[p + 3] / 255 * w[k];
      sum[0] += from.data[p] * a; sum[1] += from.data[p + 1] * a; sum[2] += from.data[p + 2] * a; sum[3] += a;
    }
    mid.set(sum.map((v, q) => Math.round(sat(q < 3 ? v / 255 : v) * 255)), (y * width + x) * 4);
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const { first, w } = down[y], sum = [0, 0, 0, 0], o = (y * width + x) * 4;
    for (let k = 0; k < w.length; k++) { const p = ((first + k) * width + x) * 4; for (let q = 0; q < 4; q++) sum[q] += mid[p + q] * w[k]; }
    const a = Math.round(sum[3]);
    if (a <= 0) continue;
    for (let q = 0; q < 3; q++) data[o + q] = Math.max(0, Math.round(sum[q])) * 255 / Math.min(255, a);
    data[o + 3] = a;
  }
  return { width, height, data };
}

/** Laid into the middle of a clear square of `size` pixels. */
export function framed(picture, size) {
  const data = new Uint8ClampedArray(size * size * 4), off = (size - picture.width) / 2;
  if (!Number.isInteger(off)) throw new Error(`${picture.width} pixels don't lie in the middle of ${size}`);
  for (let y = 0; y < picture.height; y++) data.set(picture.data.subarray(y * picture.width * 4, (y + 1) * picture.width * 4), ((y + off) * size + off) * 4);
  return { width: size, height: size, data };
}

const HEAD = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const TABLE = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = TABLE[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const guess = (a, b, c) => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
const FILTERS = [() => 0, (a) => a, (a, b) => b, (a, b) => (a + b) >> 1, guess];

export function png({ width, height, data }) {
  const chunk = (type, body) => {
    const b = Buffer.alloc(12 + body.length);
    b.writeUInt32BE(body.length); b.write(type, 4, "latin1"); b.set(body, 8);
    b.writeUInt32BE(crc(b.subarray(4, 8 + body.length)), 8 + body.length);
    return b;
  };
  const line = width * 4, raw = Buffer.alloc((line + 1) * height);
  for (let y = 0; y < height; y++) {
    let best = Infinity;
    for (let f = 0; f < 5; f++) {
      const row = Buffer.alloc(line + 1, f);
      let sum = 0;
      for (let i = 0; i < line; i++) {
        const a = i < 4 ? 0 : data[y * line + i - 4], b = y === 0 ? 0 : data[(y - 1) * line + i], c = i < 4 || y === 0 ? 0 : data[(y - 1) * line + i - 4];
        const v = (data[y * line + i] - FILTERS[f](a, b, c)) & 255;
        row[i + 1] = v; sum += v < 128 ? v : 256 - v;
      }
      if (sum < best) { best = sum; raw.set(row, y * (line + 1)); }
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head.set([8, 6], 8);
  return Buffer.concat([HEAD, chunk("IHDR", head), chunk("sRGB", Buffer.from([0])), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** Reads a PNG as `png` writes it (8 bits a channel, with alpha, not interlaced). */
export function unpng(bytes) {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!file.subarray(0, 8).equals(HEAD) || file[24] !== 8 || file[25] !== 6 || file[28] !== 0) throw new Error("not a PNG of 8 bits a channel with alpha");
  const width = file.readUInt32BE(16), height = file.readUInt32BE(20), line = width * 4, parts = [];
  for (let at = 8; at < file.length; at += 12 + file.readUInt32BE(at)) if (file.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(file.subarray(at + 8, at + 8 + file.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(parts)), data = new Uint8ClampedArray(line * height);
  for (let y = 0; y < height; y++) for (let i = 0, f = FILTERS[raw[y * (line + 1)]]; i < line; i++) {
    const a = i < 4 ? 0 : data[y * line + i - 4], b = y === 0 ? 0 : data[(y - 1) * line + i], c = i < 4 || y === 0 ? 0 : data[(y - 1) * line + i - 4];
    data[y * line + i] = (raw[y * (line + 1) + 1 + i] + f(a, b, c)) & 255;
  }
  return { width, height, data };
}

/** How the logo lies in a macOS icon: Apple's grid, a tile of 824 in 1024 with corners of 186, as MOSS's own icons have it. */
const MAC = { side: 1024, tile: 824, corner: 186 };
/** The helper's icon for one size: painted for the pixels its tile has there. */
export function macIcon(size) {
  const work = size > 256 ? 2 : 1, tile = MAC.tile * work, r = MAC.corner * work;
  const picture = paint(tile, Math.round(size * MAC.tile / MAC.side), { tile: false });
  for (let y = 0; y < tile; y++) for (let x = 0; x < tile; x++) {
    const X = Math.max(r - x - 0.5, x + 0.5 - (tile - r)), Y = Math.max(r - y - 0.5, y + 0.5 - (tile - r));
    if (X > 0 && Y > 0) picture.data[(y * tile + x) * 4 + 3] = 255 * sat(0.5 + r - Math.hypot(X, Y));
  }
  return scaled(framed(picture, MAC.side * work), size);
}

/** The entries of an .icns: its kind, and the pixels a side. None for 16 and 32 points on a plain screen (ic04, ic05): macOS 26 and later
 *  lay a dark or light plate behind those, and make a clean small one from the others when they are not there. */
export const ICNS = [["ic11", 32], ["ic12", 64], ["ic07", 128], ["ic13", 256], ["ic08", 256], ["ic14", 512], ["ic09", 512], ["ic10", 1024]];
export function icns(pictureOf) {
  const made = new Map(), parts = ICNS.map(([kind, n]) => {
    const body = made.get(n) ?? made.set(n, png(pictureOf(n))).get(n), head = Buffer.alloc(8);
    head.write(kind, "latin1"); head.writeUInt32BE(body.length + 8, 4);
    return Buffer.concat([head, body]);
  });
  const head = Buffer.alloc(8);
  head.write("icns", "latin1"); head.writeUInt32BE(8 + parts.reduce((n, p) => n + p.length, 0), 4);
  return Buffer.concat([head, ...parts]);
}

/** An .icns taken apart: each entry's picture, by its kind. */
export function unicns(bytes) {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), out = {};
  if (file.toString("latin1", 0, 4) !== "icns" || file.readUInt32BE(4) !== file.length) throw new Error("not an .icns");
  for (let at = 8; at < file.length; at += file.readUInt32BE(at + 4)) out[file.toString("latin1", at, at + 4)] = unpng(file.subarray(at + 8, at + file.readUInt32BE(at + 4)));
  return out;
}

/** The largest difference between two pictures, in one channel of one pixel, as it is seen (a clear pixel has no colour). */
export function difference(a, b) {
  if (a.width !== b.width || a.height !== b.height) return Infinity;
  let most = 0;
  for (let p = 0; p < a.data.length; p += 4) {
    const s = a.data[p + 3] / 255, t = b.data[p + 3] / 255;
    most = Math.max(most, Math.abs(a.data[p + 3] - b.data[p + 3]), ...[0, 1, 2].map((q) => Math.abs(a.data[p + q] * s - b.data[p + q] * t)));
  }
  return most;
}
