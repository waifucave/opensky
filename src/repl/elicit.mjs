export function appElicitation({ action, appId, appName }) {
  const name = appName || appId || "App";
  return {
    mode: "form",
    message: `Allow Computer Use to use "${name}"?`,
    requestedSchema: { type: "object", properties: {} },
    _meta: {
      connector_id: "computer-use",
      connector_name: "Computer Use",
      codex_approval_kind: "mcp_tool_call",
      persist: ["session", "always"],
      riskLevel: "low",
      tool_name: action,
      tool_params: { app: appId },
      tool_params_display: [{ display_name: "App", name: "app", value: name }],
    },
  };
}

export function jsElicitation({ code, title }) {
  return {
    mode: "form",
    message: title ? `Allow Node REPL to run "${title}"?` : "Allow Node REPL to run this JavaScript?",
    requestedSchema: { type: "object", properties: {} },
    _meta: {
      connector_id: "node_repl",
      connector_name: "Node REPL",
      codex_approval_kind: "mcp_tool_call",
      codex_request_type: "approval_request",
      tool_name: "js",
      tool_title: title ?? "",
      tool_description: "JavaScript to execute using the initialized cua_repl runtime.",
      tool_params: { code, title: title ?? "" },
    },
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
