import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { CONFIRMATION_CATEGORIES } from "../src/policy.mjs";
import { MOSS_JS_DESCRIPTION, MOSS_SERVER_INSTRUCTIONS, confirmationLabels, confirmationParagraph, mossGuide, mossTools, packageVersion, resolveHost } from "../src/repl/moss.mjs";
import { attachMcp, createFrameParser, encodeMessage, listedTools } from "../src/repl/server.mjs";
import { Sky } from "../src/sky.mjs";

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const FORBIDDEN = ["ChatGPT", "Codex", "codex", "rmcp", "iab", "mcpapps", "@Chrome", "OpenAI"];

function makeSky() {
  const backend = createMemoryBackend();
  return { backend, sky: new Sky(backend, { sleep: async () => {}, now: () => 0 }) };
}

async function connect({ host = "moss", capabilities = {}, sky } = {}) {
  const local = sky ? { sky, backend: sky.backend } : makeSky();
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const raw = [];
  const parser = createFrameParser((message) => messages.push(message));
  output.on("data", (chunk) => {
    raw.push(Buffer.from(chunk).toString("utf8"));
    parser(chunk);
  });
  const attached = await attachMcp({ input, output, sky: local.sky, host: host ?? undefined });
  let seq = 0;
  async function request(method, params) {
    const id = ++seq;
    input.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    const deadline = Date.now() + 6000;
    while (!messages.some((message) => message.id === id) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return messages.find((message) => message.id === id);
  }
  const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities, clientInfo: { name: "test", version: "0" } });
  return {
    ...local,
    init,
    request,
    messages,
    raw: () => raw.join(""),
    js: (code, extra = {}) => request("tools/call", { name: "js", arguments: { code, ...extra } }),
    close: () => attached.close(),
  };
}

function textOf(response) {
  return (response.result?.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("\n");
}

test("MOSS mode lists js and js_reset only, and says it is opensky", async () => {
  const mcp = await connect();
  try {
    assert.deepEqual(mcp.init.result.serverInfo, { name: "opensky", version: packageVersion() });
    assert.deepEqual(mcp.init.result.capabilities, { tools: { listChanged: true } });
    const list = await mcp.request("tools/list");
    assert.deepEqual(list.result.tools.map((tool) => tool.name), ["js", "js_reset"]);
    for (const tool of list.result.tools) assert.equal(tool.annotations, undefined);
    const hidden = await mcp.request("tools/call", { name: "turn_ended", arguments: { hook_event_name: "Stop", session_id: "s", turn_id: "t" } });
    assert.equal(hidden.result.isError, true);
    assert.equal(textOf(hidden), "unknown tool: turn_ended");
    const dirs = await mcp.request("tools/call", { name: "js_add_node_module_dir", arguments: { path: "/tmp/node_modules" } });
    assert.equal(dirs.result.isError, true);
  } finally {
    mcp.close();
  }
});

test("MOSS mode answers a client with no elicitation, and sends no elicitation to one that has it", async () => {
  for (const capabilities of [{}, { elicitation: { form: {}, url: {} } }]) {
    const mcp = await connect({ capabilities });
    try {
      const first = await mcp.js("const app = await cua.getApp('Notes'); nodeRepl.write('opened')");
      assert.equal(first.result.isError, false);
      assert.match(textOf(first), /## OpenSky on this Mac/);
      assert.match(textOf(first), /opened/);
      const second = await mcp.js("await app.click(2); await app.typeText('hello'); nodeRepl.write('acted')");
      assert.equal(second.result.isError, false, textOf(second));
      assert.match(textOf(second), /acted/);
      assert.equal(mcp.raw().includes("elicitation/create"), false);
      assert.equal(/codex/i.test(mcp.raw()), false);
      assert.equal(mcp.raw().includes("_meta"), false);
      assert.equal(mcp.raw().includes("rmcp"), false);
    } finally {
      mcp.close();
    }
  }
});

test("a js call on the memory backend answers, and an empty call is refused without codex keys", async () => {
  const mcp = await connect();
  try {
    const apps = await mcp.js("const apps = await cua.listApps(); nodeRepl.write(String(apps.length > 0))");
    assert.match(textOf(apps), /true/);
    const empty = await mcp.js("");
    assert.equal(empty.result.isError, true);
    assert.equal(empty.result._meta, undefined);
    const boom = await mcp.js("throw new Error('plain failure')");
    assert.equal(boom.result.isError, true);
    assert.match(textOf(boom), /plain failure/);
    const reset = await mcp.request("tools/call", { name: "js_reset", arguments: {} });
    assert.equal(reset.result.isError, false);
    const again = await mcp.js("nodeRepl.write('fresh')");
    assert.match(textOf(again), /## OpenSky on this Mac/);
  } finally {
    mcp.close();
  }
});

test("keys are released and a left-over clipboard is restored at the end of every cell", async () => {
  const mcp = await connect();
  const releases = () => mcp.backend.events.filter((event) => event.type === "release_keys").length;
  try {
    await mcp.js("nodeRepl.write('one')");
    assert.equal(releases(), 1);
    await mcp.js("throw new Error('second cell fails')");
    assert.equal(releases(), 2);
    // A paste that was cut off leaves the user's clipboard held back.
    mcp.sky.clipboardDirty = { text: "kept for the user", format: "text" };
    await mcp.js("nodeRepl.write('three')");
    assert.equal(releases(), 3);
    const restored = mcp.backend.events.filter((event) => event.type === "clipboard").at(-1);
    assert.equal(restored.text, "kept for the user");
    assert.equal(mcp.sky.clipboardDirty, null);
    // A cell that runs out of time is cleaned up before the runtime starts over.
    mcp.sky.clipboardDirty = { text: "kept again", format: "text" };
    const timedOut = await mcp.js("while (true) {}", { timeout_ms: 300 });
    assert.equal(timedOut.result.isError, true);
    assert.match(textOf(timedOut), /timed out/);
    assert.equal(releases(), 4);
    assert.equal(mcp.backend.events.filter((event) => event.type === "clipboard").at(-1).text, "kept again");
    // js_reset runs the same cleanup.
    mcp.sky.clipboardDirty = { text: "kept after reset", format: "text" };
    await mcp.request("tools/call", { name: "js_reset", arguments: {} });
    assert.equal(releases(), 5);
    assert.equal(mcp.backend.events.filter((event) => event.type === "clipboard").at(-1).text, "kept after reset");
  } finally {
    mcp.close();
  }
});

test("browser surfaces are refused with a plain message", async () => {
  const mcp = await connect();
  try {
    const state = await mcp.js("const state = await cua.getState(); nodeRepl.write(JSON.stringify(state.browsers))");
    assert.match(textOf(state), /\[\]/);
    for (const code of [
      "await cua.getBrowser('chrome')",
      "await cua.getBrowser({ id: 'iab' })",
      "await cua.createBrowserTab('chrome', 'https://example.com/')",
      "await cua.getTab({ url: 'https://example.com/' }, { browser: 'x' })",
      "await cua.browsers.get('extension')",
      "await agent.browsers.get('mcpapps')",
      "await nodeRepl.rpc('browser', { type: 'x' })",
    ]) {
      const refused = await mcp.js(code);
      assert.equal(refused.result.isError, true, code);
      assert.match(textOf(refused), /Web pages are not available here yet/, code);
    }
    const listed = await mcp.js("nodeRepl.write(JSON.stringify([await cua.listBrowsers(), await cua.listTabs()]))");
    assert.match(textOf(listed), /\[\[\],\[\]\]/);
    const surfaces = await mcp.js("nodeRepl.write(nodeRepl.env.CUA_REPL_ENABLED_SURFACES)");
    assert.match(textOf(surfaces), /computer$/);
  } finally {
    mcp.close();
  }
});

test("the description, the guide and every schema text avoid the old names", async () => {
  const mcp = await connect();
  try {
    const list = await mcp.request("tools/list");
    const docs = await mcp.js("nodeRepl.write(agent.documentation.get() + agent.documentation.get('confirmation'))");
    const everything = [
      MOSS_JS_DESCRIPTION,
      mossGuide(),
      confirmationParagraph(),
      JSON.stringify(mossTools()),
      JSON.stringify(list.result),
      JSON.stringify(mcp.init.result),
      textOf(docs),
    ].join("\n");
    for (const word of FORBIDDEN) assert.equal(everything.includes(word), false, `found ${word}`);
    assert.equal(/Computer Use|cua_repl|node_repl|Node REPL/.test(everything), false);
  } finally {
    mcp.close();
  }
});

test("the confirmation paragraph follows the categories in policy.mjs", () => {
  const labels = confirmationLabels();
  for (const item of CONFIRMATION_CATEGORIES) assert.ok(labels[item.id], `no wording for ${item.id}`);
  const paragraph = confirmationParagraph();
  for (const item of CONFIRMATION_CATEGORIES) assert.ok(paragraph.includes(labels[item.id]), `${item.id} is missing`);
  assert.equal(Object.keys(labels).length, CONFIRMATION_CATEGORIES.length);
});

test("the host comes from the flag or OPENSKY_HOST", () => {
  assert.equal(resolveHost(undefined, {}), "codex");
  assert.equal(resolveHost(true, { OPENSKY_HOST: "moss" }), "moss");
  assert.equal(resolveHost("moss", {}), "moss");
  assert.equal(resolveHost(undefined, { OPENSKY_HOST: "moss" }), "moss");
  assert.throws(() => resolveHost("other", {}), /Unknown host/);
});

test("Codex mode is unchanged", async () => {
  const mcp = await connect({ host: null });
  try {
    assert.deepEqual(mcp.init.result.serverInfo, { name: "rmcp", version: "1.5.0" });
    assert.ok(mcp.init.result.capabilities.experimental["codex/sandbox-state-meta"]);
    const list = await mcp.request("tools/list");
    assert.deepEqual(list.result.tools.map((tool) => tool.name), ["js", "js_add_node_module_dir", "js_reset", "turn_ended"]);
  } finally {
    mcp.close();
  }
});

function runCli(args, { env = {}, end = "stdin" } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, OPENSKY_HOST: "", OPENSKY_HELPER_SOCKET: "", ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    const done = new Promise((finish) => child.on("exit", (code, signal) => finish({ code, signal })));
    child.stdin.on("error", () => {});
    if (end === "refused") {
      done.then((status) => resolve({ ...status, out, err }));
      return;
    }
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "js", arguments: { code: "nodeRepl.write('cli ok')" } } })}\n`);
    const waiting = setInterval(() => {
      if (!out.includes('"id":2')) return;
      clearInterval(waiting);
      if (end === "stdin") child.stdin.end();
      else child.kill("SIGTERM");
    }, 20);
    const guard = setTimeout(() => { clearInterval(waiting); child.kill("SIGKILL"); }, 20000);
    done.then((status) => { clearTimeout(guard); clearInterval(waiting); resolve({ ...status, out, err }); });
  });
}

test("the server in MOSS mode stops cleanly when stdin ends or on SIGTERM", async () => {
  const viaFlag = await runCli(["repl", "--backend", "memory", "--host", "moss"], { end: "stdin" });
  assert.equal(viaFlag.code, 0, viaFlag.err);
  assert.match(viaFlag.out, /"name":"opensky"/);
  assert.match(viaFlag.out, /cli ok/);
  const viaEnv = await runCli(["repl", "--backend", "memory"], { env: { OPENSKY_HOST: "moss" }, end: "term" });
  assert.equal(viaEnv.code, 0, viaEnv.err);
  assert.match(viaEnv.out, /"name":"opensky"/);
  assert.equal(viaEnv.out.includes("codex"), false);
});

test("MOSS mode with the macOS backend and no helper socket stops before starting anything", async () => {
  const refused = await runCli(["repl", "--backend", "macos", "--host", "moss"], { end: "refused" });
  assert.equal(refused.code, 2);
  assert.match(refused.err, /OPENSKY_HELPER_SOCKET/);
});

test("no placeholder is left in the MOSS text", () => {
  const everything = [MOSS_JS_DESCRIPTION, mossGuide(), confirmationParagraph(), JSON.stringify(mossTools())].join("\n");
  assert.equal(everything.includes("OPENSKY_TEXT_TODO"), false);
});

function words(text) {
  return String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function sharedRuns(text, reference, size = 6) {
  const seen = new Set();
  const ref = words(reference);
  for (let i = 0; i + size <= ref.length; i += 1) seen.add(ref.slice(i, i + size).join(" "));
  const mine = words(text);
  const shared = new Set();
  for (let i = 0; i + size <= mine.length; i += 1) {
    const run = mine.slice(i, i + size).join(" ");
    if (seen.has(run)) shared.add(run);
  }
  return [...shared];
}

test("the six-word check finds a run planted in both texts", () => {
  assert.deepEqual(sharedRuns("x one two three four five six y", "a b One, two three four five six. z"), ["one two three four five six"]);
  assert.deepEqual(sharedRuns("one two three four five", "one two three four five"), []);
});

function descriptions(value, out = []) {
  if (Array.isArray(value)) for (const item of value) descriptions(item, out);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "description" && typeof item === "string") out.push(item);
      else descriptions(item, out);
    }
  }
  return out;
}

test("MOSS text shares no six-word run with the Codex-mode text", async () => {
  // The Codex-mode strings are loaded here at run time and never printed; only shared runs are.
  const { JS_TOOL_DESCRIPTION } = await import("../src/repl/js-description.mjs");
  const { apiText, confirmationPolicy, kernelIntro } = await import("../src/repl/docs.mjs");
  const reference = [JS_TOOL_DESCRIPTION, apiText(), confirmationPolicy(), kernelIntro()];
  for (const item of reference) assert.ok(typeof item === "string" && item.length > 200, "a Codex-mode text did not load");
  const codexTools = descriptions(listedTools(undefined));
  assert.ok(codexTools.length >= 6, "the Codex-mode tool descriptions did not load");
  reference.push(...codexTools);
  const tools = mossTools();
  const mine = [
    MOSS_SERVER_INSTRUCTIONS,
    MOSS_JS_DESCRIPTION,
    mossGuide(),
    confirmationParagraph(),
    ...tools.map((tool) => tool.description),
    ...Object.values(tools[0].inputSchema.properties).map((field) => field.description),
  ].join("\n");
  const shared = sharedRuns(mine, reference.join("\n"));
  assert.deepEqual(shared, [], `shared six-word runs:\n${shared.join("\n")}`);
});
