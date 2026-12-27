import { inflateSync } from "node:zlib";
import { encodePng } from "./png.mjs";
import { glass } from "./pointer-glass.mjs";
import { hsv, rgb } from "./pointer-color.mjs";
import { timeline } from "./pointer-motion.mjs";

// A palette contains five paintings at 1x, 2x and 3x, two glows and
// three soft-focus exposures. No tint, resampling or blur on an act.
const sources = [], cache = new Map(), streams = new WeakMap();
const source = (i) => sources[i] ??= inflateSync(Buffer.from(glass[i], "base64"));
const png = (n, data) => encodePng(n, n, (x, y) => {
  const i = 4*(y*n+x);
  return [data[i], data[i+1], data[i+2], data[i+3]];
}).toString("base64");

function palette(hex) {
  const [h,s,v] = hsv(...hex.slice(1).match(/../g).map((part) => parseInt(part,16)));
  const warm = h < .18 || h > .93;
  const exact = hex === "#1767D2" || hex === "#E96214";
  const glow = exact ? warm ? [255,140,50] : [58,150,255] : rgb(h, s, Math.max(100, v));
  const nearRed = (h < .045 || h > .945) && s > .32;
  // Leave the clear rim and neutral reflections alone. Rotate the coloured
  // facets around the chosen hue, retaining the relative shade within each
  // facet. Even graphite and pearl need a dark edge and a bright highlight.
  function tint(index) {
    const refused = index === 4;
    const data = source(refused ? 8 : index + (warm ? 4 : 0));
    if (refused ? !nearRed : exact) return data;
    const out = Buffer.from(data);
    for (let i = 0; i < out.length; i += 4) {
      if (!out[i+3]) continue;
      const [hue,sat,value] = hsv(out[i],out[i+1],out[i+2]);
      if (sat < .06) continue;
      if (refused) {
        // A red agent still has a visible change with motion disabled.
        out.set(rgb(hue, sat*.62, value + (255-value)*.55), i);
        continue;
      }
      const offset = ((hue - (warm ? .075 : .6) + 1.5)%1 - .5);
      const tint = h + offset * (warm ? .67 : .82);
      const shade = Math.pow(value/255, 1.65);
      const depth = Math.max(.18, Math.min(1, v/222));
      const shine = (1-sat)**2;
      const light = value*(depth+(1-depth)*shine);
      // Desaturating pure blue directly would turn most of the glass flat
      // white. Carry its shade into neutral colours as luminance instead.
      const neutral = (48 + 192*shade - 76*sat) * (.28+.72*v/255);
      const level = Math.max(0, Math.min(255, light + (neutral-light)*(1-s)*sat));
      out.set(rgb(tint, sat*Math.min(1, s/.9), level), i);
    }
    return out;
  }
  return { glow, tint };
}

// Integrate the 3x plate, including fractional edge pixels at 2x.
function resize(data, n) {
  if (n === 96) return data;
  const out = Buffer.alloc(n*n*4), step = 96/n;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const x0 = x*step, y0 = y*step, x1 = x0+step, y1 = y0+step;
    let a = 0, r = 0, g = 0, b = 0;
    for (let v = Math.floor(y0); v < y1; v++) for (let u = Math.floor(x0); u < x1; u++) {
      const i = 4*(v*96+u);
      const w = data[i+3]*(Math.min(x1,u+1)-Math.max(x0,u))*(Math.min(y1,v+1)-Math.max(y0,v));
      a += w;
      r += data[i]*w; g += data[i+1]*w; b += data[i+2]*w;
    }
    if (a) out.set([Math.round(r/a),Math.round(g/a),Math.round(b/a),Math.round(a/(step*step))],4*(y*n+x));
  }
  return out;
}

function halo(color, strength) {
  return encodePng(112,112,(x,y) => {
    const t = Math.max(0, Math.min(1, (Math.hypot((x+.5)/2-26,(y+.5)/2-27)-2)/23));
    const a = t < .55 ? .36-.23*t/.55 : .13*(1-t)/.45;
    return [...color,Math.round(a*strength*255)];
  }).toString("base64");
}

function soft(data, sigma) {
  const radius = Math.ceil(3*sigma);
  const weights = Array.from({ length: 2*radius+1 }, (_,i) => Math.exp(-.5*((i-radius)/sigma)**2));
  const sum = weights.reduce((a,b) => a+b);
  const rows = new Float32Array(56*32*4), out = Buffer.alloc(56*56*4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 56; x++) {
    const dest = 4*(56*y+x);
    for (let k = -radius; k <= radius; k++) {
      const u = x-13+k;
      if (u < 0 || u >= 32) continue;
      const i = 4*(32*y+u), w = weights[k+radius]*data[i+3]/sum;
      for (let c = 0; c < 3; c++) rows[dest+c] += data[i+c]*w;
      rows[dest+3] += w;
    }
  }
  for (let y = 0; y < 56; y++) for (let x = 0; x < 56; x++) {
    let a = 0, r = 0, g = 0, b = 0;
    for (let k = -radius; k <= radius; k++) {
      const v = y-13+k;
      if (v < 0 || v >= 32) continue;
      const i = 4*(56*v+x), w = weights[k+radius]/sum;
      r += rows[i]*w; g += rows[i+1]*w; b += rows[i+2]*w; a += rows[i+3]*w;
    }
    if (a) out.set([Math.round(r/a), Math.round(g/a), Math.round(b/a), Math.round(a)],4*(56*y+x));
  }
  return png(56,out);
}

export function paintings(color) {
  const hex = color.toUpperCase();
  if (cache.has(hex)) return cache.get(hex);
  const { glow, tint } = palette(hex);
  const art = [0,1,2,3,4].map(tint);
  const small = art.map((data) => resize(data,32));
  const images = [...small.map((data) => png(32,data)), ...art.map((data) => png(64,resize(data,64))),
    ...art.map((data) => png(96,data)), halo(glow,1), halo([255,32,48],2.3),
    ...[1,2.5,5].map((s) => soft(small[0],s))];
  if (cache.size >= 16) cache.delete(cache.keys().next().value);
  cache.set(hex,images);
  return images;
}

/** A Wayland session draws no pointer, and OpenSky has none there. */
export const waylandHere = () => process.platform === "linux" && Boolean(process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland");

// The one ordered connection owns sixteen slots. A replacement only changes
// future lookups. Live pointers retain their own decoded images. Reconnecting
// starts with an empty set, including after a driver crash.
export function pointerWire(stream, params) {
  const event = params.pointer;
  if (!event?.color) return params;
  if (waylandHere()) return params;
  const slots = streams.get(stream) ?? new Map();
  const pointer = { ...event };
  if (!slots.size) pointer.motion = timeline();
  function slot(color, reserved) {
    const hex = color.toUpperCase();
    if (slots.has(hex)) return slots.get(hex);
    let id = slots.size;
    if (id >= 16) {
      const [old, reuse] = [...slots].find(([,index]) => index !== reserved);
      slots.delete(old);
      id = reuse;
    }
    (pointer.install ??= {})[id] = paintings(hex);
    slots.set(hex,id);
    return id;
  }
  pointer.day = slot(event.color);
  pointer.night = event.darkColor ? slot(event.darkColor,pointer.day) : pointer.day;
  streams.set(stream,slots);
  return { ...params, pointer };
}
