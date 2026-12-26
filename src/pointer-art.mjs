// One drawing for all drivers. Absolute SVG commands in a 32 × 32 square,
// y down. The first point is the tip. This is the provisional arrow.
export const drawing = {
  hotspot: [3, 3], rim: 1.25, edge: 0.65, color: "#1767D2",
  path: "M3 3 Q3.8 2.3 5.4 3.2 L25.8 14.3 Q28.8 16.1 25.3 17.1 L18.7 18.2 Q17.7 18.4 18.2 19.3 L21.4 25.1 Q22.4 27 20.4 27.9 L18 29 Q16 29.8 15 28 L11.5 21.6 Q11.1 20.8 10.3 21.5 L6.6 25.2 Q3.9 27.8 3.7 24.1 L2.4 5.2 Q2.3 3.6 3 3 Z",
  accent: "M5.2 6.5 Q5.1 5.4 6.1 5.9 L16 11.6 Q10.8 9.5 7.6 9 Q6 8.6 5.8 14 Z",
  light: 0.22, edgeTint: [6, 33, 61], edgeMix: 0.67,
  // Angles in degrees, scales relative to the 32-point drawing. Every
  // transform pivots on the same hot spot, including the small press.
  pose: { rest: 1, thinkDegrees: 5.5, press: 0.86, drag: 0.91, wait: 0.96, waitDegrees: -5 },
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
  rim: drawing.rim, edge: drawing.edge, light: drawing.light, pose: drawing.pose,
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
  const mix = (dark, i) => Math.round(dark * drawing.edgeMix + Number.parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) * (1 - drawing.edgeMix));
  return "#" + drawing.edgeTint.map(mix).map((v) => v.toString(16).padStart(2, "0")).join("");
}

export function mark(kind, direction) {
  const lines = marks[kind] ?? [];
  if (kind !== "scroll" || !direction || direction === "down") return lines;
  return lines.map((line) => line.map((value, i) => {
    if (direction === "up") return -value;
    return line[i ^ 1] * ((i % 2 === 0) === (direction === "right") ? 1 : -1);
  }));
}
