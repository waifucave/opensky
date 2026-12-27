export function modelMessage(error, query) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error?.code;
  if (code === "element_not_found") {
    const id = /element_index (-?\d+)/.exec(message)?.[1];
    const what = id === undefined ? "That element is missing." : `${id} is not an element number in the latest list.`;
    const refresh = message.endsWith("for the screen") ? "Refresh with cua.screen.getState() and choose a current number." : "Refresh with app.getAXState({ disableDiffing: true }) and choose a current number.";
    return `${what} ${refresh}`;
  }
  if (code === "invalid_argument" && message.includes("element_index must be an integer")) {
    return "elementIndex must be an integer";
  }
  if (code === "invalid_argument" && message.startsWith("direction must")) {
    return "direction must be up, down, left, or right";
  }
  if (code === "key_not_found") return `Unknown key: ${message}`;
  if (code === "missing_argument" && message.includes("element_index or both x and y")) {
    return "coordinate must include finite x and y coordinates";
  }
  if (code === "person_active") return "The person is using the mouse or keyboard. Nothing was done; look again and go on when they stop.";
  if (code === "secure_field") return "That is a password field, which only the person fills in: nothing was read or typed. Ask them to fill it in.";
  if (code === "app_not_found") return `Invalid app: ${query ?? "app"}`;
  if (code === "missing_argument" && message.includes("text is required")) return "Pass non-empty text as a string.";
  if ((code === "missing_argument" && message.includes("format")) || (code === "invalid_argument" && message.includes("format must"))) {
    return 'Pass format as "text", "md" or "html".';
  }
  if (code === "confirmation_required") return "The user declined computer use for this app.";
  return message;
}

export function plainError(error, query) {
  const wrapped = new Error(modelMessage(error, query));
  wrapped.name = "Error";
  if (error?.code) wrapped.code = error.code;
  delete wrapped.stack;
  return wrapped;
}
