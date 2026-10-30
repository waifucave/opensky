import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { appElicitation, elicitationOutcome, jsElicitation } from "../src/repl/elicit.mjs";
import { defaultBackendName } from "../src/backends/index.mjs";
import { JS_TOOL_DESCRIPTION } from "../src/repl/js-description.mjs";
import { listedTools } from "../src/repl/server.mjs";

test("an app elicitation uses the Computer Use form", () => {
  const params = appElicitation({
    action: "click",
    appId: "com.apple.TextEdit",
    appName: "TextEdit",
    meta: { callId: "call-1", progressToken: 4, "x-codex-turn-metadata": { turn_id: "t" } },
  });
  assert.equal(params.mode, "form");
  assert.equal(params.message, 'Allow Computer Use to use "TextEdit"?');
  assert.equal(params._meta.callId, "call-1");
  assert.equal(params._meta.progressToken, 4);
  assert.deepEqual(params.requestedSchema, { type: "object", properties: {} });
  assert.equal(params._meta.connector_id, "computer-use");
  assert.equal(params._meta.connector_name, "Computer Use");
  assert.equal(params._meta.codex_approval_kind, "mcp_tool_call");
  assert.deepEqual(params._meta.persist, ["session", "always"]);
  assert.equal(params._meta.riskLevel, "low");
  assert.equal(params._meta.tool_name, "click");
  assert.deepEqual(params._meta.tool_params, { app: "com.apple.TextEdit" });
  assert.deepEqual(params._meta.tool_params_display, [{ display_name: "App", name: "app", value: "TextEdit" }]);
  const js = jsElicitation({ code: "1", title: "Count", timeout_ms: 30, description: "full description", meta: { callId: "c", progressToken: 2 } });
  assert.equal(js.message, "Review JavaScript execution: Count");
  assert.equal(js._meta.codex_strict_auto_review, true);
  assert.equal(js._meta.tool_params.timeout_ms, 30);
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
  assert.deepEqual(names, ["js", "js_add_node_module_dir", "js_reset", "turn_ended"]);
  assert.equal(listedTools().find((tool) => tool.name === "js_add_node_module_dir")._meta, undefined);
  assert.deepEqual(listedTools().find((tool) => tool.name === "turn_ended")._meta.ui.visibility, []);
  assert.equal(listedTools().find((tool) => tool.name === "js_reset").annotations.readOnlyHint, true);
  assert.equal(listedTools().find((tool) => tool.name === "js").description, JS_TOOL_DESCRIPTION);
  assert.equal(JS_TOOL_DESCRIPTION.length > 2800 && JS_TOOL_DESCRIPTION.length < 3600, true);
  assert.equal(JS_TOOL_DESCRIPTION.includes("Control native apps or browsers on the user’s computer"), false);
  const topics = ["cua.getState", "mention=tab-v1", "cua.getTab({ url }", "cua.getTab(tabId", "createBrowserTab(\"iab\"", "createBrowserTab(browserName", "cua.getBrowser({ url })", "cua.getApp", "nodeRepl.write", "emitImage", "rewriteDocumentation"];
  const positions = topics.map((topic) => JS_TOOL_DESCRIPTION.indexOf(topic));
  assert.equal(positions.every((index) => index >= 0), true);
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  const browsers = JS_TOOL_DESCRIPTION.slice(JS_TOOL_DESCRIPTION.indexOf("Browser ids"));
  const ids = ["mcpapps", "\"iab\"", "\"dot\"", "@Chrome", "@Edge"];
  const idPositions = ids.map((topic) => browsers.indexOf(topic));
  assert.equal(idPositions.every((index) => index >= 0), true);
  assert.deepEqual(idPositions, [...idPositions].sort((a, b) => a - b));
  const plugin = JSON.parse(readFileSync(new URL("../plugins/codex/.codex-plugin/plugin.json", import.meta.url), "utf8"));
  assert.equal(plugin.hooks.hooks.Stop[0].hooks[0].type, "mcp_tool");
  assert.equal(plugin.hooks.hooks.Interrupt[0].hooks[0].tool, "turn_ended");
  const manifest = JSON.parse(readFileSync(new URL("../plugins/codex/.mcp.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.mcpServers.cua_repl.omit_tools_from, ["code_mode", "deferred"]);
  assert.deepEqual(manifest.mcpServers.cua_repl.args, ["./launch.mjs"]);
  const launch = readFileSync(new URL("../plugins/codex/launch.mjs", import.meta.url), "utf8");
  assert.match(launch, /SIGTERM/);
  assert.match(launch, /SIGINT/);
  assert.match(launch, /removeListener/);
  assert.match(launch, /runtime", "src", "cli\.mjs"/);
  assert.equal(launch.includes("../../src/cli.mjs"), false);
  assert.equal(manifest.mcpServers.cua_repl.enabled, true);
  assert.equal(manifest.mcpServers.cua_repl.tools.js.output_token_limit, 25000);
  assert.equal(typeof plugin.description, "string");
  const market = JSON.parse(readFileSync(new URL("../plugins/marketplace.json", import.meta.url), "utf8"));
  assert.equal(market.plugins[0].source.path, "./codex");
  const bundled = spawnSync(process.execPath, ["scripts/bundle-codex-plugin.mjs", "--check"], { encoding: "utf8" });
  assert.equal(bundled.status, 0, bundled.stderr);
});
