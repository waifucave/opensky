function passthrough(meta) {
  const source = meta && typeof meta === "object" ? meta : {};
  return {
    callId: source.callId,
    progressToken: source.progressToken,
    turn: source["x-codex-turn-metadata"],
  };
}

export function appElicitation({ action, appId, appName, meta }) {
  const name = appName || appId || "App";
  const copied = passthrough(meta);
  const _meta = {};
  if (copied.callId != null) _meta.callId = copied.callId;
  _meta.codex_approval_kind = "mcp_tool_call";
  _meta.connector_id = "computer-use";
  _meta.connector_name = "Computer Use";
  _meta.persist = ["session", "always"];
  if (copied.progressToken != null) _meta.progressToken = copied.progressToken;
  _meta.riskLevel = "low";
  _meta.tool_name = action;
  _meta.tool_params = { app: appId };
  _meta.tool_params_display = [{ display_name: "App", name: "app", value: name }];
  if (copied.turn != null) _meta["x-codex-turn-metadata"] = copied.turn;
  return {
    mode: "form",
    message: `Allow Computer Use to use "${name}"?`,
    requestedSchema: { properties: {}, type: "object" },
    _meta,
  };
}

export function jsElicitation({ code, title, timeout_ms, description, meta }) {
  const copied = passthrough(meta);
  const params = {};
  if (code != null) params.code = code;
  if (timeout_ms != null) params.timeout_ms = timeout_ms;
  if (title != null) params.title = title;
  const _meta = {};
  if (copied.callId != null) _meta.callId = copied.callId;
  _meta.codex_approval_kind = "mcp_tool_call";
  _meta.codex_request_type = "approval_request";
  _meta.codex_strict_auto_review = true;
  _meta.connector_id = "node_repl";
  _meta.connector_name = "Node REPL";
  if (copied.progressToken != null) _meta.progressToken = copied.progressToken;
  _meta.tool_description = description;
  _meta.tool_name = "js";
  _meta.tool_params = params;
  _meta.tool_title = title ?? "";
  if (copied.turn != null) _meta["x-codex-turn-metadata"] = copied.turn;
  return {
    mode: "form",
    message: `Review JavaScript execution: ${title ?? ""}`.trimEnd(),
    requestedSchema: { properties: {}, type: "object" },
    _meta,
  };
}

export function elicitationOutcome(response, appName) {
  if (response?.error) {
    const message = response.error.message || "Elicitation failed";
    const error = new Error(message);
    error.elicitationError = true;
    return error;
  }
  const action = response?.result?.action;
  if (action === "accept" || action === "accepted") return null;
  const reported = response?.result?.message;
  if (typeof reported === "string" && reported) return new Error(reported);
  return new Error(`The user declined Computer Use for "${appName || "App"}".`);
}
