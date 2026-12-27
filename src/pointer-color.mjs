// Hue and saturation in [0,1], value and components in [0,255].
export function hsv(r, g, b) {
  const v = Math.max(r,g,b), d = v - Math.min(r,g,b);
  if (!d) return [0,0,v];
  const h = v === r ? (g-b)/d : v === g ? 2+(b-r)/d : 4+(r-g)/d;
  return [(h/6+1)%1, d/v, v];
}

export function rgb(h, s, v) {
  const channel = (n) => {
    const k = (n+h*6+6)%6;
    return Math.round(v*(1-s*Math.max(0, Math.min(k,4-k,1))));
  };
  return [channel(5), channel(3), channel(1)];
}
