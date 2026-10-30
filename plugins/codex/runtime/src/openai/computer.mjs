import { SkyError } from "../errors.mjs";
import { splitCombo, toXdotoolCombo } from "../keys.mjs";
import { solidPng } from "../png.mjs";

const TYPES = new Set(["click", "double_click", "drag", "keypress", "move", "screenshot", "scroll", "type", "wait"]);

export function parseComputerCall(call) {
  const raw = [];
  if (Array.isArray(call?.actions)) raw.push(...call.actions);
  else if (call?.action) raw.push(call.action);
  if (!raw.length) throw new SkyError("missing_argument", "Computer call has no action");
  return raw.map(normalizeAction);
}

export function unacknowledgedChecks(pending, acknowledged) {
  const ids = new Set((acknowledged ?? []).map((item) => item.id));
  return (pending ?? []).filter((item) => item?.id && !ids.has(item.id));
}

function normalizeAction(action) {
  if (!action || !TYPES.has(action.type)) {
    throw new SkyError("invalid_argument", `Unsupported action ${action?.type}`);
  }
  const next = { ...action, type: action.type };
  if (next.keys) next.keys = next.keys.map((key) => toXdotoolCombo(key).includes("+") ? toXdotoolCombo(key) : splitCombo(key)[0]);
  if (next.path) {
    next.path = next.path.map((point) => {
      if (Array.isArray(point)) return { x: point[0], y: point[1] };
      return { x: point.x, y: point.y };
    });
  }
  return next;
}

export function createMemoryDisplay(options) {
  const events = [];
  const cursor = { x: 0, y: 0 };
  return {
    events,
    environment: options.environment ?? "linux",
    currentUrl: options.currentUrl ?? null,
    async screenshot() {
      return {
        bytes: solidPng(options.width, options.height),
        width: options.width,
        height: options.height,
      };
    },
    async click(point) {
      cursor.x = point.x;
      cursor.y = point.y;
      events.push({ type: "click", ...point });
    },
    async move(point) {
      cursor.x = point.x;
      cursor.y = point.y;
      events.push({ type: "move", ...point });
    },
    async drag(path) {
      events.push({ type: "drag", path });
    },
    async scroll(point) {
      events.push({ type: "scroll", ...point });
    },
    async type(text) {
      events.push({ type: "type", text });
    },
    async key(phase, key) {
      events.push({ type: phase, key });
    },
    async wheelButton() {
      events.push({ type: "button", button: "middle" });
    },
  };
}

export class Computer {
  constructor(driver, options) {
    this.driver = driver;
    this.width = options.width;
    this.height = options.height;
    this.environment = options.environment ?? driver.environment ?? "linux";
    this.scale = options.scale ?? 1;
    this.generation = options.generation ?? "ga";
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  device(x, y) {
    return { x: Math.round(x * this.scale), y: Math.round(y * this.scale) };
  }

  async runCall(call) {
    const pending = call.pending_safety_checks ?? [];
    const acknowledged = call.acknowledged_safety_checks ?? [];
    const blocked = unacknowledgedChecks(pending, acknowledged);
    if (blocked.length) {
      throw new SkyError("safety_check_required", "Acknowledge pending safety checks before executing", { pending: blocked });
    }
    const actions = parseComputerCall(call);
    for (const action of actions) await this.#run(action);
    const shot = await this.driver.screenshot();
    if (shot.width !== this.width || shot.height !== this.height) {
      throw new SkyError(
        "screenshot_size",
        `Screenshot is ${shot.width}x${shot.height}, declared display is ${this.width}x${this.height}`,
      );
    }
    const imageUrl = `data:image/png;base64,${Buffer.from(shot.bytes).toString("base64")}`;
    const output = this.generation === "preview"
      ? {
        type: "computer_call_output",
        call_id: call.call_id,
        output: {
          type: "input_image",
          image_url: imageUrl,
          current_url: this.environment === "browser" ? (shot.currentUrl ?? this.driver.currentUrl ?? null) : undefined,
        },
        acknowledged_safety_checks: acknowledged,
      }
      : {
        type: "computer_call_output",
        call_id: call.call_id,
        output: { type: "computer_screenshot", image_url: imageUrl, detail: "original" },
        acknowledged_safety_checks: acknowledged,
      };
    return output;
  }

  async #run(action) {
    if (action.type === "screenshot") return;
    if (action.type === "wait") {
      await this.sleep(action.ms ?? 1000);
      return;
    }
    if (action.type === "type") {
      await this.driver.type(action.text ?? "");
      return;
    }
    if (action.type === "keypress") {
      const keys = action.keys ?? [];
      for (const key of keys) await this.driver.key("keydown", key);
      if (action.duration) await this.sleep(Math.min(Number(action.duration), 10) * 1000);
      for (const key of [...keys].reverse()) await this.driver.key("keyup", key);
      return;
    }
    if (action.type === "move") {
      await this.driver.move(this.device(action.x, action.y));
      return;
    }
    if (action.type === "scroll") {
      const dx = action.scroll_x ?? 0;
      const dy = action.scroll_y ?? 0;
      const clicksX = Math.max(dx === 0 ? 0 : 1, Math.round(Math.abs(dx) / 100));
      const clicksY = Math.max(dy === 0 ? 0 : 1, Math.round(Math.abs(dy) / 100));
      await this.driver.scroll({
        ...this.device(action.x ?? 0, action.y ?? 0),
        scrollX: dx,
        scrollY: dy,
        clicksX: Math.sign(dx) * clicksX,
        clicksY: Math.sign(dy) * clicksY,
        keys: action.keys ?? [],
      });
      return;
    }
    if (action.type === "drag") {
      await this.driver.drag((action.path ?? []).map((point) => this.device(point.x, point.y)));
      return;
    }
    const count = action.type === "double_click" ? 2 : (action.click_count ?? 1);
    const button = action.button ?? "left";
    if (button === "back" || button === "forward") {
      if (!this.driver.historyButton) {
        throw new SkyError("unsupported_button", `${button} is not available on this display`);
      }
      await this.driver.historyButton(button);
      return;
    }
    const mapped = button === "wheel" ? "middle" : button;
    const point = this.device(action.x, action.y);
    for (const key of action.keys ?? []) await this.driver.key("keydown", key);
    try {
      await this.driver.click({ ...point, button: mapped, count });
    } finally {
      for (const key of [...(action.keys ?? [])].reverse()) await this.driver.key("keyup", key);
    }
  }
}
