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

/**
 * Empty text and a selection that covers the whole value replace AXValue.
 * Any other selection is an AXSelectedText replacement at the cursor.
 */
export function textEditPlan({ value = "", selectionLocation = null, selectionLength = 0 } = {}) {
  const current = String(value);
  const location = selectionLocation == null ? current.length : selectionLocation;
  const replacesAll = current.length === 0 || (location === 0 && selectionLength >= current.length);
  return replacesAll ? { method: "ax-value", replacesAll: true } : { method: "ax-selected-text", replacesAll: false };
}

/** Escape on a keypad presses All Clear. Entry Clear is only the first press when AC is not showing. */
export function escapeClearPlan({ hasAllClear, hasEntryClear }) {
  if (hasAllClear) return { ok: true, presses: ["all-clear"], error: null };
  if (hasEntryClear) return { ok: true, presses: ["entry-clear", "all-clear"], error: null };
  return { ok: false, presses: [], error: "no_focused_element" };
}

export function postedTextResult(changed) {
  if (!changed) return { ok: false, error: "type_failed" };
  return { ok: true, error: null };
}

export function looksLikeUrl(text) {
  const body = String(text ?? "").replace(/[\r\n]+$/g, "").trim();
  if (!body || /[\s]/.test(body)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(body)) return true;
  if (/^www\./i.test(body)) return true;
  const host = body.split(/[/?#:]/, 1)[0];
  if (/^localhost$/i.test(host)) return true;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  const tld = labels.at(-1);
  if (!tld || tld.length < 2 || !/^[a-z]+$/i.test(tld)) return false;
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label) || /^[a-z0-9]$/i.test(label));
}

/**
 * The address field is used when it is focused, the text looks like a URL,
 * or the text ends with a newline. Other page-focus text is no_focused_element.
 */
export function addressTypePlan(text, options = {}) {
  const raw = String(text ?? "");
  const confirm = /[\r\n]/.test(raw);
  let value = raw;
  while (value.endsWith("\n") || value.endsWith("\r")) value = value.slice(0, -1);
  const ends = /[\r\n]$/.test(raw);
  const use = options.addressFocused === true || ends || looksLikeUrl(raw);
  if (!use) return { post: false, method: null, value, confirm: false, error: "no_focused_element" };
  return { post: false, method: "ax", value, confirm, error: null };
}

/** Background Calculator-like keys press the matching button and post nothing. */
export function calculatorKeyPlan({ keypad, hasButton }) {
  if (keypad && hasButton) return { ok: true, error: null, events: [] };
  return { ok: false, error: "no_focused_element", events: [] };
}

/**
 * Return, Enter, Escape, Tab, arrows, and function keys do not need an
 * AXValue change. They still post only when the target is frontmost and
 * owns the focused element.
 */
export function nonTextKeyPlan({ frontmost, focusedBelongsToTarget, focusedSettable }) {
  if (focusedBelongsToTarget && focusedSettable) return { ok: true, error: null, events: [], via: "ax" };
  if (!frontmost || !focusedBelongsToTarget) return { ok: false, error: "no_focused_element", events: [] };
  return { ok: true, error: null, events: ["postToPid"], via: "post" };
}
