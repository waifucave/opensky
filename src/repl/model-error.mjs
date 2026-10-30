export function modelMessage(error, query) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error?.code;
  if (code === "element_not_found") {
    const id = /element_index (-?\d+)/.exec(message)?.[1] ?? "0";
    return `Computer Use server error -10005: ${id} is an invalid element ID`;
  }
  if (code === "invalid_argument" && message.includes("element_index must be an integer")) {
    return "elementIndex must be an integer";
  }
  if (code === "invalid_argument" && message.startsWith("direction must")) {
    return "direction must be up, down, left, or right";
  }
  if (code === "key_not_found") return `Computer Use server error -10005: ${message}`;
  if (code === "missing_argument" && message.includes("element_index or both x and y")) {
    return "coordinate must include finite x and y coordinates";
  }
  if (code === "app_not_found") return `Invalid app: ${query ?? "app"}`;
  if (code === "missing_argument" && (message.includes("text is required") || message.includes("format") || message === "text is required")) {
    return "Invalid params";
  }
  if (code === "invalid_argument" && message.includes("format must")) return "Invalid params";
  if (code === "confirmation_required") return "The user declined computer use for this app.";
  return message;
}

export function plainError(error, query) {
  const wrapped = new Error(modelMessage(error, query));
  wrapped.name = "Error";
  delete wrapped.stack;
  return wrapped;
}
