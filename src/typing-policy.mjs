/**
 * Key delivery for the macOS driver.
 * A background app never receives CGEvent key or unicode events. Those events
 * are posted only when the target is frontmost and its focused element belongs
 * to it, and a text insertion still has to show up in AXValue or the selection.
 * Accessibility edits do not post events.
 */

export function keyEventPlan({ frontmost, focusedBelongsToTarget, focusedSettable }) {
  if (focusedBelongsToTarget && focusedSettable) {
    return { post: false, edit: "ax", error: null };
  }
  if (!frontmost || !focusedBelongsToTarget) {
    return { post: false, edit: null, error: "no_focused_element" };
  }
  return { post: true, edit: null, error: null };
}

export function planKeyDelivery(state) {
  const plan = keyEventPlan(state);
  if (plan.error) return { ok: false, error: plan.error, events: [] };
  if (plan.edit === "ax") return { ok: true, error: null, events: [] };
  if (plan.post) return { ok: true, error: null, events: ["postToPid"] };
  return { ok: false, error: "no_focused_element", events: [] };
}

export function postedTextResult(changed) {
  if (!changed) return { ok: false, error: "type_failed" };
  return { ok: true, error: null };
}

export function addressTypePlan(text) {
  const raw = String(text ?? "");
  const confirm = /[\r\n]/.test(raw);
  let value = raw;
  while (value.endsWith("\n") || value.endsWith("\r")) value = value.slice(0, -1);
  return { post: false, method: "ax", value, confirm };
}
