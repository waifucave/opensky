import { pointerArt } from "../../src/pointer.mjs";

export const states = ["appear", "rest", "think", "move", "click", "double", "right", "type", "key", "scroll", "drag", "drop", "wait", "refused", "done"];
export const gallery = states.map((kind) => ({
  ...pointerArt(kind, "down"), color: "#1767D2", darkColor: "#63C5FC",
  age: kind === "think" ? 0.35 : kind === "move" ? 0.025 : kind === "double" ? 0.22 : 0.15,
}));
