// Codex mode asks the user before OpenSky acts on an app or runs a js call, through an MCP form
// elicitation. MOSS mode never asks: its host app decides first.
//
// The `_meta` keys below are Codex interop fields: the names are the ones Codex reads on an approval
// request, and the values are OpenSky's. Codex uses them to show the request as a tool approval and to
// offer "this session" and "always", so the user is not asked again on every action. callId, progressToken
// and the turn metadata are copied from the tool call so the host can tie the prompt to it.

function passthrough(meta) {
  const source = meta && typeof meta === "object" ? meta : {};
  return {
    callId: source.callId,
    progressToken: source.progressToken,
    // Codex interop field: Codex's turn metadata on the tool call, handed back on the prompt.
    turn: source["x-codex-turn-metadata"],
  };
}

export function appElicitation({ action, appId, appName, meta }) {
  const name = appName || appId || "App";
  const copied = passthrough(meta);
  const _meta = {};
  if (copied.callId != null) _meta.callId = copied.callId;
  // Codex interop field: the approval kind Codex shows as a tool approval.
  _meta.codex_approval_kind = "mcp_tool_call";
  // Codex interop fields: who is asking, as Codex shows it.
  _meta.connector_id = "opensky";
  _meta.connector_name = "OpenSky";
  // Codex interop field: the choices Codex may remember the answer for.
  _meta.persist = ["session", "always"];
  if (copied.progressToken != null) _meta.progressToken = copied.progressToken;
  // Codex interop fields: the action and its parameters, as Codex shows and remembers them.
  // Codex interop field: how Codex rates the request.
  _meta.riskLevel = "low";
  _meta.tool_name = action;
  _meta.tool_params = { app: appId };
  _meta.tool_params_display = [{ display_name: "App", name: "app", value: name }];
  if (copied.turn != null) _meta["x-codex-turn-metadata"] = copied.turn;
  return {
    mode: "form",
    message: `Allow OpenSky to use "${name}"?`,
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
  // Codex interop fields: the approval kind and request type Codex shows as a tool approval, and its
  // automatic review of the code.
  _meta.codex_approval_kind = "mcp_tool_call";
  _meta.codex_request_type = "approval_request";
  _meta.codex_strict_auto_review = true;
  // Codex interop fields: who is asking, as Codex shows it.
  _meta.connector_id = "opensky";
  _meta.connector_name = "OpenSky";
  if (copied.progressToken != null) _meta.progressToken = copied.progressToken;
  // Codex interop fields: the tool, its description, title and parameters, as Codex shows them.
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
  return new Error(`The user declined OpenSky for "${appName || "App"}".`);
}
