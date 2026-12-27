// Time is in milliseconds. One immutable track per motion is shared by
// AppKit, GDI+ and Cairo. The helpers sample elapsed time, never queue frames
// or wait for a drawing before sending input. Only travel needs live geometry.
const clamp = (t) => Math.min(1,Math.max(0,t));
const ease = (u) => {
  const t = clamp(u);
  return t < .5 ? 4*t**3 : 1-4*(1-t)**3;
};
const press = (t) => t < 60 ? ease(t/60) : 1-ease((t-100)/140);
const durations = { rest: 0, wait: 0, appear: 550, done: 450, think: 1400,
  click: 240, double: 410, drag: 120, drop: 200, refused: 1200, short: 340, long: 620 };
const round = (x) => Math.round(x*1e5)/1e5;

export function pose(kind, ms, reduce = false) {
  const u = clamp(ms/(durations[kind] || 1));
  const frame = {};
  let red = 0, layer = 0, mix = 0, blur = 0, alpha = 1;
  if (kind === "refused") {
    const turn = reduce ? 0 : .17*Math.sin(ms*Math.PI*22/1000)*clamp(1-ms/420);
    // Rotate about the centre of the body on the tip-to-notch axis. The
    // helper mirrors this transform along with the painting at an edge.
    if (turn) {
      frame.angle = turn;
      frame.x = 9.5*(1-Math.cos(turn)) + 11*Math.sin(turn);
      frame.y = 11*(1-Math.cos(turn)) - 9.5*Math.sin(turn);
    }
    red = clamp(ms/70)*(1-ease((ms-750)/450));
  } else if (kind === "appear" || kind === "done") {
    const k = reduce ? +(kind === "appear") : 1-(kind === "appear" ? 1-u : u)**3;
    alpha = k;
    frame.size = .55+.45*k;
    blur = 5*(1-k);
  } else if (kind === "think" && !reduce) {
    frame.angle = Math.sin(2*Math.PI*u)*.13*(1-u);
    layer = 1;
    mix = Math.sin(Math.PI*u);
  } else if (kind === "short" || kind === "long") {
    const e = reduce ? 1 : ease(u), v = reduce ? 0 : Math.sin(Math.PI*u)**2;
    frame.progress = e;
    frame.stretch = (kind === "short" ? .1 : .2)*v;
    if (kind === "short") {
      frame.tip = reduce ? 0 : .16*Math.sin(2*Math.PI*u)*(1-.4*u);
    } else {
      frame.arc = .34*e*(1-e);
      frame.turn = v;
    }
  } else if (kind === "wait") {
    layer = 3;
    mix = 1;
  } else if (["click","double","drag","drop"].includes(kind)) {
    layer = 2;
    mix = kind === "drag" ? ease(u) : kind === "drop" ? 1-ease(u) :
      Math.max(press(ms), kind === "double" ? press(ms-170) : 0);
    if (!reduce) frame.size = 1-.15*mix;
  }
  for (const key of Object.keys(frame)) frame[key] = round(frame[key]);
  // The first five indices select the current display's 1x, 2x or 3x
  // painting. Halos and soft focus sit on a wider canvas around the tip.
  const layers = [];
  function put(index, weight) {
    if (round(weight*alpha) > 0) layers.push([index,round(weight*alpha)]);
  }
  put(15,1-red);
  put(16,red);
  if (blur > 0) {
    const levels = [0,1,2.5,5], ids = [0,17,18,19];
    const i = levels.findIndex((level) => level >= blur);
    const k = (blur-levels[i-1])/(levels[i]-levels[i-1]);
    put(ids[i-1],1-k);
    put(ids[i],k);
  } else {
    put(0,1);
    put(layer,mix);
    put(4,red);
  }
  return { ...frame, layers };
}

let tracks;
export function timeline() {
  if (tracks) return tracks;
  tracks = {};
  for (const [kind,duration] of Object.entries(durations)) for (const reduced of [false,true]) {
    const rows = [];
    let last;
    // Keep an explicit end time even for a long static hold. Native timers
    // sleep until the next different frame and stop at the end of the track.
    for (let ms = 0; ms <= duration; ms += 10) {
      const current = pose(kind,ms,reduced);
      const value = JSON.stringify(current);
      if (value !== last) rows.push({ ms, ...current });
      last = value;
    }
    tracks[(reduced ? "quiet-" : "") + kind] = rows;
  }
  return tracks;
}
