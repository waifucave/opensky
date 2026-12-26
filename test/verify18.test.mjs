import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { appElicitation, elicitationOutcome, jsElicitation } from "../src/repl/elicit.mjs";
import { defaultBackendName } from "../src/backends/index.mjs";
import { MOSS_JS_DESCRIPTION } from "../src/repl/moss.mjs";
import { listedTools } from "../src/repl/server.mjs";

test("an app elicitation asks for OpenSky and carries the Codex approval fields", () => {
  const params = appElicitation({
    action: "click",
    appId: "com.apple.TextEdit",
    appName: "TextEdit",
    meta: { callId: "call-1", progressToken: 4, "x-codex-turn-metadata": { turn_id: "t" } },
  });
  assert.equal(params.mode, "form");
  assert.equal(params.message, 'Allow OpenSky to use "TextEdit"?');
  assert.equal(params._meta.callId, "call-1");
  assert.equal(params._meta.progressToken, 4);
  assert.deepEqual(params.requestedSchema, { type: "object", properties: {} });
  assert.equal(params._meta.connector_id, "opensky");
  assert.equal(params._meta.connector_name, "OpenSky");
  assert.equal(params._meta.codex_approval_kind, "mcp_tool_call");
  assert.deepEqual(params._meta.persist, ["session", "always"]);
  assert.equal(params._meta.riskLevel, "low");
  assert.deepEqual(params._meta["x-codex-turn-metadata"], { turn_id: "t" });
  assert.equal(params._meta.tool_name, "click");
  assert.deepEqual(params._meta.tool_params, { app: "com.apple.TextEdit" });
  assert.deepEqual(params._meta.tool_params_display, [{ display_name: "App", name: "app", value: "TextEdit" }]);
  const js = jsElicitation({ code: "1", title: "Count", timeout_ms: 30, description: "full description", meta: { callId: "c", progressToken: 2 } });
  assert.equal(js.message, "Review JavaScript execution: Count");
  assert.equal(js._meta.tool_params.timeout_ms, 30);
  assert.equal(js._meta.connector_id, "opensky");
  assert.equal(js._meta.codex_approval_kind, "mcp_tool_call");
  assert.equal(js._meta.codex_request_type, "approval_request");
  assert.equal(js._meta.codex_strict_auto_review, true);
  assert.equal(js._meta.tool_name, "js");
  const protocol = elicitationOutcome({ error: { message: "invalid elicitation" } }, "TextEdit");
  assert.equal(protocol.message, "invalid elicitation");
  assert.equal(protocol.message.includes("declined"), false);
  assert.equal(elicitationOutcome({ result: { action: "accept" } }, "TextEdit"), null);
});

test("the Codex plugin hooks are grouped and the repl defaults to the platform backend", () => {
  const hooks = JSON.parse(readFileSync(new URL("../plugins/codex/opensky.json", import.meta.url), "utf8"));
  assert.equal(Array.isArray(hooks.hooks.Stop[0].hooks), true);
  assert.equal(hooks.hooks.Stop[0].hooks[0].type, "mcp_tool");
  assert.equal(hooks.hooks.SubagentStop[0].hooks[0].input.session_id, "${agent_id}");
  assert.match(hooks.mcp_servers.opensky.args[0], /launch\.mjs/);
  const cli = readFileSync(new URL("../src/cli.mjs", import.meta.url), "utf8");
  const repl = cli.slice(cli.indexOf('if (command === "repl")'), cli.indexOf('else if (command === "doctor")'));
  assert.match(repl, /defaultBackendName\(\)/);
  // The platform backend stays the default; memory appears only behind the browser-only opt-in.
  assert.match(repl, /browserOnly \? "memory" : \(backendName \?\? defaultBackendName\(\)\)/);
  if (process.platform === "darwin") assert.equal(defaultBackendName(), "macos");
  if (process.platform === "linux") assert.equal(defaultBackendName(), "linux");
});

test("tools/list keeps all four tools and hides two from the model", () => {
  const names = listedTools().map((tool) => tool.name);
  assert.deepEqual(names, ["js", "js_add_node_module_dir", "js_reset", "turn_ended"]);
  assert.equal(listedTools().find((tool) => tool.name === "js_add_node_module_dir")._meta, undefined);
  assert.deepEqual(listedTools().find((tool) => tool.name === "turn_ended")._meta.ui.visibility, []);
  assert.equal(listedTools().find((tool) => tool.name === "js_reset").annotations.readOnlyHint, true);
  assert.equal(listedTools().find((tool) => tool.name === "js").description, MOSS_JS_DESCRIPTION);
  const plugin = JSON.parse(readFileSync(new URL("../plugins/codex/.codex-plugin/plugin.json", import.meta.url), "utf8"));
  assert.equal(plugin.hooks.hooks.Stop[0].hooks[0].type, "mcp_tool");
  assert.equal(plugin.hooks.hooks.Interrupt[0].hooks[0].tool, "turn_ended");
  for (const event of ["Stop", "Interrupt", "SubagentStop"]) assert.equal(plugin.hooks.hooks[event][0].hooks[0].server, "opensky", event);
  const manifest = JSON.parse(readFileSync(new URL("../plugins/codex/.mcp.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.mcpServers.opensky.omit_tools_from, ["code_mode", "deferred"]);
  assert.deepEqual(manifest.mcpServers.opensky.args, ["./launch.mjs"]);
  assert.equal(manifest.mcpServers.opensky.cwd, ".");
  const launch = readFileSync(new URL("../plugins/codex/launch.mjs", import.meta.url), "utf8");
  assert.match(launch, /SIGTERM/);
  assert.match(launch, /SIGINT/);
  assert.match(launch, /removeListener/);
  assert.match(launch, /runtime", "src", "cli\.mjs"/);
  assert.equal(launch.includes("../../src/cli.mjs"), false);
  assert.equal(manifest.mcpServers.opensky.enabled, true);
  assert.equal(manifest.mcpServers.opensky.tools.js.output_token_limit, 25000);
  assert.equal(typeof plugin.description, "string");
  assert.equal(plugin.mcpServers, "./.mcp.json");
  assert.match(launch, /playwright/);
  assert.match(launch, /OPENSKY_SURFACES/);
  assert.match(launch, /mkdtempSync/);
  assert.match(launch, /rmSync/);
  assert.equal(launch.includes("opensky-npm-cache"), false);
  assert.match(launch, /\["ignore", 2, 2\]/);
});
