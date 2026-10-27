import { SkyError } from "../errors.mjs";

const UNSUPPORTED = new Set(["zoom", "cursor_position", "left_mouse_down", "left_mouse_up"]);

export function anthropicToActions(name, input = {}) {
  if (UNSUPPORTED.has(name)) {
    return { supported: false, reason: `${name} has no OpenAI computer action. The call is refused rather than guessed.` };
  }
  const coordinate = input.coordinate;
  const point = Array.isArray(coordinate) ? { x: coordinate[0], y: coordinate[1] } : {};
  const keys = input.text ? String(input.text).split("+") : undefined;
  switch (name) {
    case "screenshot":
      return { supported: true, actions: [{ type: "screenshot" }] };
    case "left_click":
      return { supported: true, actions: [{ type: "click", ...point, button: "left", keys }] };
    case "right_click":
      return { supported: true, actions: [{ type: "click", ...point, button: "right", keys }] };
    case "middle_click":
      return { supported: true, actions: [{ type: "click", ...point, button: "wheel", keys }] };
    case "double_click":
      return { supported: true, actions: [{ type: "click", ...point, keys, click_count: 2 }] };
    case "triple_click":
      return { supported: true, actions: [{ type: "click", ...point, keys, click_count: 3 }] };
    case "mouse_move":
      return { supported: true, actions: [{ type: "move", ...point }] };
    case "left_click_drag": {
      const start = input.start_coordinate ?? [0, 0];
      const end = input.coordinate ?? [0, 0];
      return {
        supported: true,
        actions: [{
          type: "drag",
          path: [{ x: start[0], y: start[1] }, { x: end[0], y: end[1] }],
          keys,
        }],
      };
    }
    case "scroll": {
      const amount = Number(input.scroll_amount ?? 1);
      const direction = input.scroll_direction ?? "down";
      const pixels = amount * 100;
      const scroll = { scroll_x: 0, scroll_y: 0, ...point, keys };
      if (direction === "up") scroll.scroll_y = -pixels;
      else if (direction === "down") scroll.scroll_y = pixels;
      else if (direction === "left") scroll.scroll_x = -pixels;
      else if (direction === "right") scroll.scroll_x = pixels;
      else throw new SkyError("invalid_argument", `Unknown scroll_direction ${direction}`);
      return { supported: true, actions: [{ type: "scroll", ...scroll }] };
    }
    case "type":
      return { supported: true, actions: [{ type: "type", text: input.text ?? "" }] };
    case "key": {
      const repeat = Math.min(Math.max(Number(input.repeat ?? 1), 1), 100);
      const actions = [];
      for (let index = 0; index < repeat; index += 1) {
        actions.push({ type: "keypress", keys: String(input.text ?? "").split("+") });
      }
      return { supported: true, actions };
    }
    case "hold_key":
      return {
        supported: true,
        actions: [{ type: "keypress", keys: String(input.text ?? "").split("+"), duration: input.duration }],
      };
    case "wait":
      return { supported: true, actions: [{ type: "wait", ms: Math.round(Number(input.duration ?? 1) * 1000) }] };
    default:
      throw new SkyError("invalid_argument", `Unknown Anthropic computer tool ${name}`);
  }
}
