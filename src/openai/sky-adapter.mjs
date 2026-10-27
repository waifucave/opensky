const GAPS = new Set(["move"]);

export async function applyOpenAIActions(sky, app, actions, options = {}) {
  const gaps = [];
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (const action of actions) {
    if (GAPS.has(action.type)) {
      gaps.push(action.type);
      continue;
    }
    if (action.type === "wait") {
      await sleep(action.ms ?? 1000);
      continue;
    }
    if (action.type === "screenshot") {
      const state = await sky.get_app_state({ app });
      void state.screenshot;
      continue;
    }
    if (action.type === "click" || action.type === "double_click") {
      await sky.click({
        app,
        x: action.x,
        y: action.y,
        mouse_button: action.button === "wheel" ? "middle" : (action.button ?? "left"),
        click_count: action.type === "double_click" ? 2 : (action.click_count ?? 1),
        key: action.keys?.length ? action.keys.join("+") : undefined,
      });
      continue;
    }
    if (action.type === "drag") {
      const path = action.path ?? [];
      const from = path[0] ?? { x: 0, y: 0 };
      const to = path[path.length - 1] ?? from;
      await sky.drag({ app, from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y });
      continue;
    }
    if (action.type === "type") {
      await sky.type_text({ app, text: action.text ?? "" });
      continue;
    }
    if (action.type === "keypress") {
      await sky.press_key({ app, key: (action.keys ?? []).join("+") });
      continue;
    }
    if (action.type === "scroll") {
      const direction = (action.scroll_y ?? 0) >= 0 && (action.scroll_x ?? 0) === 0
        ? "down"
        : (action.scroll_y ?? 0) < 0
          ? "up"
          : (action.scroll_x ?? 0) < 0
            ? "left"
            : "right";
      const pixels = Math.abs((action.scroll_y || action.scroll_x) ?? 100);
      const span = 100;
      await sky.scroll({
        app,
        x: action.x,
        y: action.y,
        direction,
        pages: pixels / span,
      });
    }
  }
  return gaps;
}
