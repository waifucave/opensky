// One drawing for all drivers. Absolute SVG commands in a 32 × 32 square,
// y down. The first point is the tip. This is the provisional arrow.
const drawing = {
  hotspot: [3, 3], rim: 1.25, edge: 0.65,
  path: "M3 3 L25 16 Q26 16.8 24.7 17.1 L16.5 18.1 L21 26 Q21.5 27 20.5 27.5 L17 29 Q16 29.5 15.5 28.5 L11.2 20.2 L5 26 Q4 27 4 25.5 Z",
  accent: "",
};

// Flatten just once. Each closed contour becomes one list of x,y pairs
// relative to the tip. The drivers fill them together with the even-odd rule.
export function contours(path, [ox, oy]) {
  const tokens = path.match(/[MLQCZ]|-?(?:\d*\.)?\d+/g) ?? [];
  const paths = [];
  let line;
  for (let i = 0; i < tokens.length;) {
    const op = tokens[i++];
    if (op === "Z") continue;
    if (op === "M") paths.push(line = []);
    const pair = () => [+tokens[i++] - ox, +tokens[i++] - oy];
    if (op === "M" || op === "L") line.push(...pair());
    else {
      if (op !== "C" && op !== "Q") throw new Error("Expected an absolute pointer path command");
      const points = [line.slice(-2), pair(), ...(op === "C" ? [pair()] : []), pair()];
      for (let step = 1; step <= 8; step++) {
        let curve = points;
        const t = step / 8;
        while (curve.length > 1) curve = curve.slice(1).map(([x, y], j) =>
          [curve[j][0] * (1 - t) + x * t, curve[j][1] * (1 - t) + y * t]);
        line.push(...curve[0].map((v) => Math.round(v * 100) / 100));
      }
    }
  }
  return paths;
}

export const arrow = {
  outline: contours(drawing.path, drawing.hotspot), accent: contours(drawing.accent, drawing.hotspot),
  rim: drawing.rim, edge: drawing.edge,
};

// Strokes centred in a 20-point disc. Never display typed text or key values.
const dots = (xs, ys) => ys.flatMap((y) => xs.map((x) => [x - 0.35, y, x + 0.35, y]));
const marks = {
  think: dots([-4, 0, 4], [0]),
  wait: [[-4,-5, 4,-5], [-4,5, 4,5], [-3,-5, -3,-3, 3,3, 3,5], [3,-5, 3,-3, -3,3, -3,5]],
  right: [[-4,-4, 4,-4], [-4,0, 4,0], [-4,4, 4,4]],
  type: [[-3,-5, 0,-4, 3,-5], [0,-4, 0,4], [-3,5, 0,4, 3,5]],
  key: [[-5,-4, 5,-4, 6,-3, 6,3, 5,4, -5,4, -6,3, -6,-3, -5,-4], ...dots([-3,0,3], [-1.4]), [-2,1.5, 2,1.5]],
  drag: dots([-2, 2], [-4, 0, 4]),
  refused: [[-3.5,-3.5, 3.5,3.5], [3.5,-3.5, -3.5,3.5]],
  scroll: [[-4,-4, 0,0, 4,-4], [-4,1, 0,5, 4,1]],
};

// Tint the outside edge towards deep navy, keeping the white rim distinct
// even on a light surface. Interpolate the three sRGB channels separately.
export function edgeColor(hex) {
  const mix = (dark, i) => Math.round(dark * 0.67 + Number.parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) * 0.33);
  return "#" + [6, 33, 61].map(mix).map((v) => v.toString(16).padStart(2, "0")).join("");
}

export function mark(kind, direction) {
  const lines = marks[kind] ?? [];
  if (kind !== "scroll" || !direction || direction === "down") return lines;
  return lines.map((line) => line.map((value, i) => {
    if (direction === "up") return -value;
    return line[i ^ 1] * ((i % 2 === 0) === (direction === "right") ? 1 : -1);
  }));
}
