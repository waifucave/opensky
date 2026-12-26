import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { calls } from "./call-context.mjs";
import { WHO_META, whoOf } from "./pill.mjs";
import { arrow, drawing, edgeColor, mark } from "./pointer-art.mjs";

// Each runtime owns a pointer. The driver connection, like the desktop, is shared.
// A screen tree goes through the very same backend as an attached tree, so only
// requests within an attached operation may carry a drawing.
const attached = new AsyncLocalStorage();

export function pointerKind(cmd, input) {
  switch (cmd) {
    case "tree": case "screenshot": return "think";
    case "click": return ["right", "r"].includes(input.button) ? "right" : input.count > 1 ? "double" : "click";
    case "secondary": return input.action === "show menu" ? "right" : "click";
    case "type_text": case "set_value": case "select_text": return "type";
    case "press_key": return "key";
    case "drag": case "scroll": return cmd;
  }
}

export function pointerArt(kind, direction, color = drawing.color, darkColor) {
  return { kind, ...arrow, mark: mark(kind, direction), color, darkColor, edgeColor: edgeColor(color),
    darkEdgeColor: darkColor && edgeColor(darkColor) };
}

// No extra request on an act. Send window-local points so following a window
// does not depend on the age of the last picture. Only send geometry and ink.
export function withPointer(cmd, params) {
  const op = attached.getStore();
  if (!op || !op.live() || calls.getStore()?.stopped) return params;
  // Start travelling while the app is being resolved. This is only a hint
  // for an existing pointer. Actual input always lands on the verified point.
  if (cmd === "ensure_app" && ["click", "drag", "scroll"].includes(op.method)) {
    const app = op.sky.remembersApp(params.query);
    const tree = op.sky.trees.get(app?.id);
    const { x, y, from_x, from_y, element_index } = op.input;
    const box = element_index == null ? null : tree?.nodes.find((item) => item.index === element_index)?.bounds;
    const at = box ? [box.x + Math.floor(box.width / 2), box.y + Math.floor(box.height / 2)] : [x ?? from_x, y ?? from_y];
    const ref = tree?.windowRef;
    if (ref && at.every(Number.isFinite) && at[0] >= 0 && at[1] >= 0 && at[0] < ref.width && at[1] < ref.height) {
      return { ...params, pointer: { id: op.id, kind: "move", mark: [], at, window: ref } };
    }
    return params;
  }
  const kind = pointerKind(cmd, params);
  if (!kind) return params;
  const { id, color, darkColor, sky } = op;
  const pointer = { id, ...pointerArt(kind, params.direction, color, darkColor) };
  if (kind !== "think") {
    const tree = sky.trees.get(params.query);
    const ref = params.windowRef ?? tree?.windowRef;
    if (!ref) return params;
    pointer.window = ref;
    if (kind === "drag") {
      pointer.at = [params.fromX - ref.screenX, params.fromY - ref.screenY];
      pointer.to = [params.toX - ref.screenX, params.toY - ref.screenY];
    } else if (Number.isFinite(params.x) && !params.accessibilityOnly) {
      pointer.at = [params.x - ref.screenX, params.y - ref.screenY];
    } else if (params.elementIndex != null) {
      const box = tree?.nodes.find((node) => (node.driverIndex ?? node.index) === params.elementIndex)?.bounds;
      if (box) pointer.at = [box.x + box.width / 2, box.y + box.height / 2];
    }
  }
  op.sent();
  return { ...params, pointer };
}

export class AttachedPointer {
  #id;
  #sent = false;
  constructor(backend) { this.backend = backend; }

  // Only for state changes without an input or a read. Never start a driver
  // just to take down a drawing, or make an app depend on presentation.
  signal(kind, options) {
    if (this.#sent) void this.backend.pointer({ id: this.#id, kind, mark: mark(kind), ...options }).catch(() => {});
  }

  end(kind = "hide") {
    this.signal(kind);
    this.#sent = false;
    this.#id = undefined;
  }

  async run(sky, name, args, invoke) {
    if (!this.backend.pointer) return invoke();
    const meta = sky.currentCallMeta;
    if (name === "screen" || meta?.[WHO_META]?.pointer === false) {
      this.end();
      return invoke();
    }
    if (name !== "getApp" && name !== "app" && !(name === "computer" && args.payload?.app)) return invoke();
    const id = this.#id ??= randomUUID();
    const { color, darkColor } = whoOf(meta);
    const live = () => this.#id === id;
    try {
      return await attached.run({ id, sky, color, darkColor, live, method: args.method, input: args.payload ?? {},
        sent: () => { this.#sent = true; } }, invoke);
    } catch (error) {
      if (live() && !calls.getStore()?.stopped) this.signal("refused");
      throw error;
    }
  }
}
