import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { appElicitation, elicitationOutcome, jsElicitation } from "../src/repl/elicit.mjs";
import { defaultBackendName } from "../src/backends/index.mjs";
import { listedTools } from "../src/repl/server.mjs";

test("an app elicitation uses the Computer Use form", () => {
  const params = appElicitation({ action: "click", appId: "com.apple.TextEdit", appName: "TextEdit" });
  assert.equal(params.mode, "form");
  assert.equal(params.message, 'Allow Computer Use to use "TextEdit"?');
  assert.deepEqual(params.requestedSchema, { type: "object", properties: {} });
  assert.equal(params._meta.connector_id, "computer-use");
  assert.equal(params._meta.connector_name, "Computer Use");
  assert.equal(params._meta.codex_approval_kind, "mcp_tool_call");
  assert.deepEqual(params._meta.persist, ["session", "always"]);
  assert.equal(params._meta.riskLevel, "low");
  assert.equal(params._meta.tool_name, "click");
  assert.deepEqual(params._meta.tool_params, { app: "com.apple.TextEdit" });
  assert.deepEqual(params._meta.tool_params_display, [{ display_name: "App", name: "app", value: "TextEdit" }]);
  const js = jsElicitation({ code: "1", title: "Count" });
  assert.equal(js._meta.connector_id, "node_repl");
  assert.equal(js._meta.connector_name, "Node REPL");
  assert.equal(js._meta.codex_request_type, "approval_request");
  assert.equal(js._meta.tool_name, "js");
  const protocol = elicitationOutcome({ error: { message: "invalid elicitation" } }, "TextEdit");
  assert.equal(protocol.message, "invalid elicitation");
  assert.equal(protocol.message.includes("declined"), false);
  assert.equal(elicitationOutcome({ result: { action: "accept" } }, "TextEdit"), null);
});

test("codex hooks are grouped and the repl defaults to the platform backend", () => {
  const hooks = JSON.parse(readFileSync(new URL("../plugins/codex/cua_repl.json", import.meta.url), "utf8"));
  assert.equal(Array.isArray(hooks.hooks.Stop[0].hooks), true);
  assert.equal(hooks.hooks.Stop[0].hooks[0].type, "mcp_tool");
  assert.equal(hooks.hooks.SubagentStop[0].hooks[0].input.session_id, "${agent_id}");
  assert.match(hooks.mcp_servers.cua_repl.args[0], /launch\.mjs/);
  const cli = readFileSync(new URL("../src/cli.mjs", import.meta.url), "utf8");
  const repl = cli.slice(cli.indexOf('if (command === "repl")'), cli.indexOf('else if (command === "doctor")'));
  assert.match(repl, /defaultBackendName\(\)/);
  assert.equal(repl.includes('"memory"'), false);
  if (process.platform === "darwin") assert.equal(defaultBackendName(), "macos");
  if (process.platform === "linux") assert.equal(defaultBackendName(), "linux");
});

test("tools/list keeps all four tools and hides two from the model", () => {
  const names = listedTools().map((tool) => tool.name);
  assert.deepEqual(names, ["js", "js_reset", "js_add_node_module_dir", "turn_ended"]);
  assert.deepEqual(listedTools().find((tool) => tool.name === "turn_ended")._meta.ui.visibility, []);
  assert.equal(listedTools().find((tool) => tool.name === "js_reset").annotations.idempotentHint, true);
});
