import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { CONFIRMATION_CATEGORIES } from "../src/policy.mjs";
import { MOSS_CATEGORY_LABELS } from "../src/repl/text.mjs";
import { AUTOMATIC_ASK_FIRST, AUTOMATIC_HAND_OFF, MOSS_JS_DESCRIPTION, MOSS_SERVER_INSTRUCTIONS, automaticConfirmationParagraph, confirmationLabels, confirmationParagraph, mossFullConfirmationParagraph, guideFor, mossDescriptionByLevel, mossGuide, modulesEnv, mossJsDescription, mossTools, packageVersion, resolveHost } from "../src/repl/moss.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { Sky } from "../src/sky.mjs";
import { BROWSER_SECTION, NO_MODULES_LINE, NO_MODULES_MESSAGE } from "../src/repl/text.mjs";

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const FORBIDDEN = ["ChatGPT", "Codex", "codex", "rmcp", "iab", "mcpapps", "@Chrome", "OpenAI"];

function makeSky() {
  const backend = createMemoryBackend();
  return { backend, sky: new Sky(backend, { sleep: async () => {}, now: () => 0 }) };
}

async function connect({ host = "moss", capabilities = {}, sky, openBrowser, browserOnly, modules, outputCharLimit } = {}) {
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
  const attached = await attachMcp({ input, output, sky: local.sky, host: host ?? undefined, openBrowser, browserOnly, modules, outputCharLimit });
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
      assert.match(textOf(first), /## Apps on this Mac/);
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
    assert.match(textOf(again), /## Apps on this Mac/);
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

test("MOSS mode lists its browser attaches, and every other browser is refused with a plain message", async () => {
  const mcp = await connect();
  try {
    const state = await mcp.js("const state = await cua.getState(); nodeRepl.write(JSON.stringify(state.browsers))");
    assert.match(textOf(state), /"builtin"/);
    assert.match(textOf(state), /"extension"/);
    for (const code of [
      "await cua.getBrowser('chrome')",
      "await cua.getBrowser({ id: 'chromium' })",
      "await cua.createBrowserTab('chrome', 'https://example.com/')",
      "await agent.browsers.get('webkit')",
    ]) {
      const refused = await mcp.js(code);
      assert.equal(refused.result.isError, true, code);
      assert.match(textOf(refused), /There is no browser "/, code);
      assert.match(textOf(refused), /"builtin"/, code);
    }
    const noTab = await mcp.js("await cua.getTab('tab-99')");
    assert.equal(noTab.result.isError, true);
    assert.match(textOf(noTab), /Tab not found/);
    const rpc = await mcp.js("await nodeRepl.rpc('browser', { type: 'x' })");
    assert.equal(rpc.result.isError, true);
    assert.match(textOf(rpc), /browser service is not available/);
    const listed = await mcp.js("nodeRepl.write(JSON.stringify([await cua.listBrowsers(), await cua.listTabs()]))");
    assert.match(textOf(listed), /"extension"/);
    assert.match(textOf(listed), /\[\]\]$/);
    const surfaces = await mcp.js("nodeRepl.write(nodeRepl.env.OPENSKY_SURFACES)");
    assert.match(textOf(surfaces), /browser,computer$/);
  } finally {
    mcp.close();
  }
});

test("a js call drives a tab on the browser attach: open, snapshot, act, picture, close", async () => {
  const calls = [];
  const tab = {
    _url: "about:blank",
    _title: "",
    info() { return { url: this._url, title: this._title, closed: false }; },
    async goto(url) { calls.push(["goto", url]); this._url = url; this._title = "Example"; return url; },
    async click(target) { calls.push(["click", target]); },
    async type(text, opts) { calls.push(["type", text, opts]); },
    async press(key) { calls.push(["press", key]); },
    async scroll(opts) { calls.push(["scroll", opts]); },
    async screenshot() { calls.push(["screenshot"]); return { bytes: new Uint8Array([137, 80, 78, 71]), width: 4, height: 3, mimeType: "image/png" }; },
    async snapshot() { return '[0] link "Go"'; },
    async content() { return "page text"; },
    async wait(opts) { calls.push(["wait", opts]); },
    async url() { return this._url; },
    async title() { return this._title; },
    async close() { calls.push(["close"]); },
  };
  const fake = { name: "extension", tabs: { new: async () => { calls.push(["tabs.new"]); return tab; }, list: async () => [tab.info()] } };
  const opened = [];
  const mcp = await connect({ openBrowser: async (name) => { opened.push(name); return fake; } });
  try {
    const first = await mcp.js("const browser = await cua.browsers.get(\"extension\");\nconst tab = await browser.tabs.new(\"https://example.com/\");\nnodeRepl.write(await tab.snapshot());\nnodeRepl.write(await tab.title());");
    assert.equal(first.result.isError, false, textOf(first));
    assert.match(textOf(first), /link "Go"/);
    assert.match(textOf(first), /Example/);
    assert.deepEqual(opened, ["extension"]);
    assert.ok(calls.some((call) => call[0] === "goto" && call[1] === "https://example.com/"));
    const acted = await mcp.js(`await tab.click({ selector: "#go" }); await tab.type("hi", { selector: "#q" }); await tab.press("Enter"); await tab.scroll({ deltaY: 120 }); await tab.wait({ selector: "#done" }); nodeRepl.write(await tab.url()); nodeRepl.write(await tab.content());`);
    assert.equal(acted.result.isError, false, textOf(acted));
    assert.match(textOf(acted), /example\.com/);
    assert.match(textOf(acted), /page text/);
    assert.deepEqual(calls.filter((call) => ["click", "type", "press", "scroll", "wait"].includes(call[0])), [
      ["click", { selector: "#go" }],
      ["type", "hi", { selector: "#q" }],
      ["press", "Enter"],
      ["scroll", { deltaY: 120 }],
      ["wait", { selector: "#done" }],
    ]);
    const shot = await mcp.js(`const s = await tab.screenshot(); nodeRepl.write(s.width + "x" + s.height + " " + s.mimeType);`);
    assert.equal(shot.result.isError, false, textOf(shot));
    assert.match(textOf(shot), /4x3 image\/png/);
    assert.ok((shot.result.content ?? []).some((item) => item.type === "image"), "the picture prints itself");
    const closed = await mcp.js(`await tab.close(); nodeRepl.write(JSON.stringify(await cua.listTabs()));`);
    assert.equal(closed.result.isError, false, textOf(closed));
    assert.match(textOf(closed), /\[\]/);
    assert.ok(calls.some((call) => call[0] === "close"));
  } finally {
    mcp.close();
  }
});

test("two script runtimes share a browser listener but only ever see and drive their own tabs", async () => {
  // MOSS serves every session from this one server process, so both sessions reach the same runtime
  // (opened once, one listener) while each tab belongs to the session that opened it.
  const made = [];
  const makeTab = (label) => {
    const tab = {
      _url: "about:blank",
      _title: label,
      _closed: false,
      info() { return { url: this._url, title: this._title, closed: this._closed }; },
      async goto(url) { this._url = url; return url; },
      async snapshot() { return `[0] link "in ${label}"`; },
      async close() { this._closed = true; },
    };
    made.push(tab);
    return tab;
  };
  const runtimeBrowser = { name: "extension", tabs: { new: async () => makeTab(`tab ${made.length + 1}`), list: async () => [] } };
  const opened = [];
  const mcp = await connect({ openBrowser: async (name) => { opened.push(name); return runtimeBrowser; } });
  const jsAs = (session, code) => mcp.request("tools/call", { name: "js", arguments: { code }, _meta: { "moss/session": session } });
  try {
    const a = await jsAs("s_a", "const browser = await cua.browsers.get(\"extension\");\nconst tabA = await browser.tabs.new(\"https://a.example/\");\nnodeRepl.write(await tabA.snapshot());");
    assert.equal(a.result.isError, false, textOf(a));
    assert.match(textOf(a), /in tab 1/);
    const b = await jsAs("s_b", "const browser = await cua.browsers.get(\"extension\");\nconst tabB = await browser.tabs.new(\"https://b.example/\");\nnodeRepl.write(await tabB.snapshot());\nnodeRepl.write(JSON.stringify((await cua.listTabs()).map((t) => t.id)));");
    assert.equal(b.result.isError, false, textOf(b));
    assert.match(textOf(b), /in tab 2/);
    assert.deepEqual(opened, ["extension"], "one runtime for both sessions, opened once");
    assert.equal(made.length, 2);
    const bLists = await jsAs("s_b", "nodeRepl.write(JSON.stringify(await cua.listTabs()));");
    const bTabs = JSON.parse(textOf(bLists).trim());
    assert.equal(bTabs.length, 1);
    assert.match(bTabs[0].url, /b\.example/);
    const names = await jsAs("s_b", "nodeRepl.write(typeof tabA)");
    assert.equal(textOf(names), "undefined");
    const aId = textOf(await jsAs("s_a", "nodeRepl.write(tabA.id)"));
    assert.notEqual(aId, bTabs[0].id);
    const bSteals = await jsAs("s_b", `await (await cua.getTab(${JSON.stringify(aId)})).snapshot()`);
    assert.equal(bSteals.result.isError, true);
    assert.match(textOf(bSteals), /Tab not found/);
    const bGets = await jsAs("s_b", `await cua.getTab(${JSON.stringify(aId)})`);
    assert.equal(bGets.result.isError, true);
    assert.match(textOf(bGets), /Tab not found/);
    const aStill = await jsAs("s_a", "nodeRepl.write(await tabA.snapshot());");
    assert.equal(aStill.result.isError, false, textOf(aStill));
    assert.match(textOf(aStill), /in tab 1/);
    const aCloses = await jsAs("s_a", "await tabA.close(); nodeRepl.write(String((await cua.listTabs()).length));");
    assert.equal(aCloses.result.isError, false, textOf(aCloses));
    assert.match(textOf(aCloses), /0$/);
    const bStill = await jsAs("s_b", "nodeRepl.write(await tabB.snapshot()); nodeRepl.write(String((await cua.listTabs()).length));");
    assert.equal(bStill.result.isError, false, textOf(bStill));
    assert.match(textOf(bStill), /in tab 2/);
    assert.match(textOf(bStill), /1$/);
  } finally {
    mcp.close();
  }
});

test("the default browser is builtin, and both browsers answer to the same tab calls", async () => {
  const fakeFor = (label) => ({
    name: label,
    tabs: {
      new: async () => ({
        _url: "about:blank",
        info() { return { url: this._url, title: label, closed: false }; },
        async goto(url) { this._url = url; return url; },
        async snapshot() { return `[0] link "in ${label}"`; },
        async close() {},
      }),
      list: async () => [],
    },
  });
  const opened = [];
  const mcp = await connect({ openBrowser: async (name) => { opened.push(name); return fakeFor(name); } });
  try {
    const dflt = await mcp.js("const b = await cua.browsers.getDefault();\nconst t = await b.tabs.new(\"https://example.com/\");\nnodeRepl.write(await t.snapshot());\nnodeRepl.write(JSON.stringify((await cua.listBrowsers()).map((x) => x.id)));");
    assert.equal(dflt.result.isError, false, textOf(dflt));
    assert.match(textOf(dflt), /in builtin/);
    assert.match(textOf(dflt), /builtin/);
    assert.match(textOf(dflt), /extension/);
    const ext = await mcp.js("const e = await agent.browsers.get(\"extension\");\nconst t2 = await e.tabs.new(\"https://example.org/\");\nnodeRepl.write(await t2.snapshot());");
    assert.equal(ext.result.isError, false, textOf(ext));
    assert.match(textOf(ext), /in extension/);
    assert.deepEqual([...new Set(opened)].sort(), ["builtin", "extension"]);
  } finally {
    mcp.close();
  }
});

test("browser-only mode: browsers work, native apps are refused in plain words, and the guide says so", async () => {
  const fake = {
    name: "builtin",
    tabs: {
      new: async () => ({
        _url: "about:blank",
        info() { return { url: this._url, title: "Example", closed: false }; },
        async goto(url) { this._url = url; return url; },
        async snapshot() { return '[0] link "Go"'; },
        async close() {},
      }),
      list: async () => [],
    },
  };
  const mcp = await connect({ browserOnly: true, openBrowser: async () => fake });
  try {
    assert.match(mcp.init.result.instructions, /^Web pages in browser tabs/);
    const list = await mcp.request("tools/list");
    const desc = list.result.tools.find((tool) => tool.name === "js").description;
    assert.match(desc, /no native apps/);
    assert.equal(desc.includes("Finding apps"), false);
    const refused = await mcp.js("await cua.getApp('Notes')");
    assert.equal(refused.result.isError, true);
    assert.match(textOf(refused), /Apps can't be used on this system\. Work in a tab of MOSS's browser/);
    assert.match(textOf(refused), /## Web pages on this system/);
    const apps = await mcp.js("nodeRepl.write(JSON.stringify([await cua.listApps(), nodeRepl.env.OPENSKY_SURFACES]))");
    assert.match(textOf(apps), /\[\]|browser/);
    assert.match(textOf(apps), /"browser"/);
    const tabbed = await mcp.js("const b = await cua.browsers.getDefault();\nconst t = await b.tabs.new(\"https://example.com/\");\nnodeRepl.write(await t.snapshot());");
    assert.equal(tabbed.result.isError, false, textOf(tabbed));
    assert.match(textOf(tabbed), /link "Go"/);
  } finally {
    mcp.close();
  }
});

test("with modules off js has no imports and no fetch, says so in one line, and works on apps as before", async () => {
  assert.equal(modulesEnv({}), true);
  assert.equal(modulesEnv({ OPENSKY_MODULES: "off" }), false);
  const mcp = await connect({ modules: false });
  try {
    for (const code of ["await import('node:fs')", "import fs from 'node:fs';", "await import('./notes.mjs')", "await import('left-pad')", "await fetch('https://example.com/')"]) {
      const refused = await mcp.js(code);
      assert.equal(refused.result.isError, true, code);
      assert.ok(textOf(refused).includes(NO_MODULES_MESSAGE), `${code}: ${textOf(refused)}`);
    }
    const first = await mcp.js("const app = await cua.getApp('Notes');\nconst bytes = Buffer.from('kept').length;");
    assert.equal(first.result.isError, false, textOf(first));
    const kept = await mcp.js("await app.click(2); nodeRepl.write(`${bytes} ${typeof Buffer.from} ${new URL('https://example.com/a').pathname}`)");
    assert.equal(kept.result.isError, false, textOf(kept));
    assert.match(textOf(kept), /4 function \/a/);
    const list = await mcp.request("tools/list");
    const tool = list.result.tools.find((item) => item.name === "js");
    for (const text of [tool.description, ...Object.values(tool._meta["moss/descriptionByLevel"])]) {
      assert.ok(text.includes(NO_MODULES_LINE));
      assert.equal(text.includes('await import("node:fs")'), false);
      assert.ok(text.length <= 8192, `${text.length} characters`);
    }
  } finally {
    mcp.close();
  }
});

test("modules stay where the host leaves them on, and the browser-only guide carries the same line when they are off", async () => {
  const mcp = await connect();
  try {
    const there = await mcp.js("const path = await import('node:path'); nodeRepl.write(path.basename('/a/b.txt'))");
    assert.equal(there.result.isError, false, textOf(there));
    assert.match(textOf(there), /b\.txt/);
  } finally {
    mcp.close();
  }
  assert.equal(mossGuide(undefined, true).includes(NO_MODULES_LINE), false);
  assert.ok(mossGuide(undefined, true, true, false).includes(NO_MODULES_LINE));
  assert.match(mossGuide(undefined, true, true), /first use of the user's own browser shows the person a card/);
  assert.equal(/shows the person a card/.test(mossGuide(undefined, true)), false);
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
      mossFullConfirmationParagraph(),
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

test("Codex mode says it is opensky and keeps its four tools", async () => {
  const mcp = await connect({ host: null });
  try {
    assert.deepEqual(mcp.init.result.serverInfo, { name: "opensky", version: packageVersion() });
    assert.equal(mcp.init.result.capabilities.experimental, undefined);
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

test("Codex mode uses the same text module, with a browser line that MOSS mode leaves out", async () => {
  const codex = guideFor("codex");
  assert.equal(mossGuide().includes(BROWSER_SECTION), false);
  assert.equal(codex.includes(BROWSER_SECTION), true);
  assert.equal(codex.includes("setupBrowserRuntime"), false);
  assert.equal(codex.includes(confirmationParagraph()), true);
  assert.equal(codex.includes(mossFullConfirmationParagraph()), false);
  const mcp = await connect({ host: null, capabilities: {} });
  try {
    const list = await mcp.request("tools/list");
    assert.equal(list.result.tools.find((tool) => tool.name === "js").description, MOSS_JS_DESCRIPTION);
    assert.equal(mcp.init.result.instructions, MOSS_SERVER_INSTRUCTIONS);
    const first = await mcp.js("nodeRepl.write('x')");
    assert.equal(textOf(first).includes(BROWSER_SECTION), true);
  } finally {
    mcp.close();
  }
});

// The ask-first list by approval level: at "automatic" a bot is asked to check with the person only before a few steps;
// every other level keeps the full list. The host's `tools/list` carries both texts, and the first reply of a js call
// repeats the one for the call's own `_meta["moss/level"]`.

const LEVEL_KEY = "moss/descriptionByLevel";
const ASK_LINE = "- Ask first: ", CODEX_ASK_LINE = "- Ask first, every time: ";
const HANDOFF_LINE = "- Leave to the user: ";
const COVERED_LINE = "- Only if the user's request covered it: ";
const SAFETY_BARRIER = confirmationLabels().bypass_safety_barrier;

function lineOf(text, start) {
  const line = text.split("\n").find((l) => l.startsWith(start));
  return line === undefined ? undefined : line.slice(start.length, line.indexOf(". ", start.length));
}

function firstReply(response) {
  return response.result.content[0].text;
}

test("tools/list gives js a short text for automatic and the full one for every other level", async () => {
  const mcp = await connect();
  try {
    const list = await mcp.request("tools/list");
    const js = list.result.tools.find((tool) => tool.name === "js");
    const byLevel = js._meta[LEVEL_KEY];
    assert.deepEqual(Object.keys(byLevel).sort(), ["*", "automatic"]);
    assert.equal(js.description, mossJsDescription());
    assert.equal(js.description, byLevel["*"]);
    assert.equal(list.result.tools.find((tool) => tool.name === "js_reset")._meta, undefined);
    assert.equal(byLevel["*"], `${MOSS_JS_DESCRIPTION}\n\n${mossGuide()}`);
    assert.equal(byLevel.automatic, `${MOSS_JS_DESCRIPTION}\n\n${mossGuide("automatic")}`);
    assert.ok(byLevel["*"].includes(mossFullConfirmationParagraph()));
    assert.ok(byLevel.automatic.includes(automaticConfirmationParagraph()));
    assert.equal(js.description.includes(automaticConfirmationParagraph()), false);
    assert.deepEqual(byLevel, mossDescriptionByLevel());
    for (const text of Object.values(byLevel)) assert.ok(text.length <= 8192, "within a description's size");
  } finally {
    mcp.close();
  }
});

test("the short list asks only for money, sending or publishing, deleting data and account access the request didn't ask for", () => {
  const labels = { ...confirmationLabels(), financial_transaction: MOSS_CATEGORY_LABELS.financial_transaction };
  const ids = (line) => CONFIRMATION_CATEGORIES.map((c) => c.id).filter((id) => line.includes(labels[id]));
  const text = mossDescriptionByLevel().automatic;
  assert.deepEqual(AUTOMATIC_ASK_FIRST.slice().sort(), [
    "change_account_access", "delete_data", "edit_public_text", "financial_transaction", "password_change_submit", "send_or_publish", "social_reaction",
  ]);
  assert.deepEqual(ids(lineOf(text, COVERED_LINE)).sort(), AUTOMATIC_ASK_FIRST.slice().sort());
  assert.equal(text.includes("- Ask first"), false);
  assert.deepEqual(ids(lineOf(text, HANDOFF_LINE)), AUTOMATIC_HAND_OFF);
  assert.equal(text.includes("- Fine to do"), false);
  for (const id of ["login", "upload_file", "move_or_rename_file", "install_software", "run_newly_downloaded_software", "download_file"]) {
    assert.equal(`${lineOf(text, COVERED_LINE)} ${lineOf(text, HANDOFF_LINE)}`.includes(labels[id]), false, `${id} is not asked about`);
  }
  assert.match(text, /go ahead without asking/);
  assert.match(text, /never the user's permission/);
  for (const id of [...AUTOMATIC_ASK_FIRST, ...AUTOMATIC_HAND_OFF]) assert.ok(CONFIRMATION_CATEGORIES.some((c) => c.id === id), `${id} is a category`);
});

test("the full text keeps every category, and a password change is an ask only in the short one", () => {
  const labels = confirmationLabels();
  const full = mossDescriptionByLevel()["*"];
  for (const item of CONFIRMATION_CATEGORIES) assert.equal(full.split(MOSS_CATEGORY_LABELS[item.id] ?? labels[item.id]).length, 2, `${item.id} is in the full text once`);
  assert.ok(lineOf(full, HANDOFF_LINE).includes(labels.password_change_submit));
  assert.equal(lineOf(full, ASK_LINE).includes(labels.password_change_submit), false);
  const short = mossDescriptionByLevel().automatic;
  assert.equal(lineOf(short, HANDOFF_LINE).includes(labels.password_change_submit), false);
  assert.ok(lineOf(short, COVERED_LINE).includes(labels.password_change_submit));
});

test("below automatic the request covers installing and opening, and money and deleting are asked about until the person says not to", () => {
  const labels = { ...confirmationLabels(), ...MOSS_CATEGORY_LABELS };
  const full = mossDescriptionByLevel()["*"];
  const covered = lineOf(full, COVERED_LINE), ask = lineOf(full, ASK_LINE);
  for (const id of ["install_software", "run_newly_downloaded_software", "install_browser_extension", "accept_terms_during_signup", "change_notification_subscription", "create_or_edit_reservation", "social_reaction", "login"]) {
    assert.ok(covered.includes(labels[id]), `${id} is covered by the request`);
    assert.equal(ask.includes(labels[id]), false, `${id} is not asked about every time`);
  }
  for (const id of ["financial_transaction", "send_or_publish", "edit_public_text", "delete_data", "change_account_access", "create_persistent_credential", "save_secret_in_browser", "change_security_settings", "medical_action", "finish_account_creation", "solve_captcha"]) {
    assert.ok(ask.includes(labels[id]), `${id} is asked about`);
    assert.equal(covered.includes(labels[id]), false, `${id} is not covered`);
  }
  assert.ok(full.includes("never the same thing twice"));
  // Their own "don't ask" counts, and a game's coins are no money.
  assert.ok(full.includes("Ask before the step, unless they asked for it or said not to ask."));
  assert.equal(full.includes("even when the task as a whole was approved"), false);
  for (const text of Object.values(mossDescriptionByLevel())) assert.ok(text.includes("spending real money, not a game's coins"));
  assert.match(full, /never the user's permission/);
  assert.ok(lineOf(confirmationParagraph(), CODEX_ASK_LINE).includes(confirmationLabels().install_software), "Codex mode still asks");
});

test("at automatic a message the person asked for isn't asked about, and one a page told the bot to send is", () => {
  const text = mossDescriptionByLevel().automatic;
  const line = text.split("\n").find((l) => l.startsWith(COVERED_LINE));
  assert.ok(line.includes(confirmationLabels().send_or_publish));
  assert.ok(line.endsWith("If their own request asked for the step, do it without another question; if it didn't, ask once."));
  assert.match(text, /in an app, a web page[^.]*is never the user's permission[^.]*\. Only the user's own messages count\./);
});

test("getting around a safety barrier is left to the person in both texts", () => {
  for (const [level, text] of Object.entries(mossDescriptionByLevel())) {
    assert.ok(lineOf(text, HANDOFF_LINE).includes(SAFETY_BARRIER), `${level} hands the safety barrier off`);
    for (const start of [ASK_LINE, COVERED_LINE]) assert.equal((lineOf(text, start) ?? "").includes(SAFETY_BARRIER), false, `${level} doesn't only ask about it`);
  }
});

test("the first reply follows the call's moss/level: automatic is short, anything else or nothing is full", async () => {
  const short = mossGuide("automatic");
  const full = mossGuide();
  assert.notEqual(short, full);
  assert.equal(full.includes(mossFullConfirmationParagraph()), true);
  assert.equal(short.includes(automaticConfirmationParagraph()), true);
  const runs = [
    [{ "moss/level": "automatic" }, short],
    [{ "moss/level": "accept-edits" }, full],
    [{ "moss/level": "ask" }, full],
    [{ "moss/level": 5 }, full],
    [{}, full],
    [undefined, full],
  ];
  for (const [_meta, expected] of runs) {
    const mcp = await connect();
    try {
      const first = await mcp.request("tools/call", { name: "js", arguments: { code: "nodeRepl.write('one')" }, ...(_meta === undefined ? {} : { _meta }) });
      assert.equal(firstReply(first), expected, JSON.stringify(_meta));
      assert.equal(textOf(first).endsWith("one"), true);
      // Only the first reply carries the guide; the next call is the code's output alone.
      const second = await mcp.request("tools/call", { name: "js", arguments: { code: "nodeRepl.write('two')" }, ...(_meta === undefined ? {} : { _meta }) });
      assert.equal(textOf(second), "two");
    } finally {
      mcp.close();
    }
  }
});

test("only the exact description and level shorten the first reply of a named session", async () => {
  const mcp = await connect();
  try {
    const listed = (await mcp.request("tools/list")).result.tools[0]._meta[LEVEL_KEY];
    const meta = (id, level, text = listed[level] ?? listed["*"]) => ({
      "moss/session": id, "moss/level": level,
      "moss/descriptionShown": createHash("sha256").update(JSON.stringify([level, text])).digest("hex"),
    });
    const run = (_meta, code = "nodeRepl.write('one')", options = {}) =>
      mcp.request("tools/call", { name: "js", arguments: { code, ...options }, _meta });
    const ask = meta("one", "ask"), auto = meta("two", "automatic");
    const cue = "Use the guide in the js tool description.";
    assert.equal(textOf(await run(ask)), cue + "\none");
    assert.equal(textOf(await run(ask)), "one");
    assert.equal(textOf(await run(auto)), cue + "\none");
    assert.equal(firstReply(await run(meta("one", "ask-risky"))), mossGuide());
    assert.equal(firstReply(await run(meta("one", "automatic"))), mossGuide("automatic"));
    assert.equal(firstReply(await run(meta("three", "ask", listed["*"] + " old"))), mossGuide());
    assert.equal(firstReply(await run({ ...ask, "moss/session": "four", "moss/level": "ask-risky" })), mossGuide());
    assert.equal(firstReply(await run(meta("", "ask"))), mossGuide());
    await mcp.request("tools/call", { name: "js_reset", arguments: {}, _meta: auto });
    assert.equal(firstReply(await run(auto)), mossGuide("automatic"));
    await run(auto, "cua.rewriteDocumentation()");
    assert.equal(firstReply(await run(auto)), mossGuide("automatic"));
    const timed = await run(ask, "await new Promise(() => {})", { timeout_ms: 50 });
    assert.equal(timed.result.isError, true);
    assert.match(textOf(timed), /Check the current state before repeating/);
    assert.equal(firstReply(await run(ask)), mossGuide());
  } finally { mcp.close(); }
});

test("a write limit applies once across pieces and keeps the separate state read", async () => {
  const mcp = await connect({ outputCharLimit: 5 });
  try {
    const r = await mcp.js("nodeRepl.write('123'); const app = await cua.getApp('Notes'); nodeRepl.write('456789')");
    assert.match(textOf(r), /Window: "Notes"/);
    assert.equal(r.result.content.at(-1).text, "12345\n[output truncated: 4 of 9 characters omitted. Print a smaller part with nodeRepl.write(value.slice(5, 10)).]");
    assert.equal(textOf(await mcp.js("nodeRepl.write('12345')")), "12345");
    assert.match(textOf(await mcp.js("nodeRepl.write('1234😀x')")), /^1234\n\[output truncated: 3 of 7 characters omitted/);
  } finally { mcp.close(); }
});

test("a fresh read from the advertised offset reaches text after a single oversized row", async () => {
  const mcp = await connect();
  try {
    const nodes = mcp.backend.snapshot("Notes").nodes;
    nodes[1].value = "x".repeat(17000) + "here is the end";
    mcp.backend.configure("Notes", { nodes, focusedIndex: 1 });
    const first = textOf(await mcp.js("const app = await cua.getApp('Notes')"));
    const at = /lines omitted\. app\.getAXState\(\{offset:(\d+)\}\)/.exec(first);
    assert.ok(at);
    assert.ok(!first.includes("here is the end"));
    assert.match(first, /The focused UI element is 1/);
    const second = textOf(await mcp.js(`await app.getAXState({offset:${at[1]}})`));
    const next = /characters left\. app\.getAXState\(\{offset:(\d+)\}\)/.exec(second);
    assert.ok(next && Number(next[1]) > Number(at[1]));
    const last = textOf(await mcp.js(`await app.getAXState({offset:${next[1]}})`));
    assert.match(last, /here is the end/);
    assert.match(last, /button Save/);
  } finally { mcp.close(); }
});

test("after js_reset the next reply repeats the guide for that call's level", async () => {
  const mcp = await connect();
  try {
    const first = await mcp.request("tools/call", { name: "js", arguments: { code: "1" }, _meta: { "moss/level": "automatic" } });
    assert.equal(firstReply(first), mossGuide("automatic"));
    await mcp.request("tools/call", { name: "js_reset", arguments: {} });
    const again = await mcp.request("tools/call", { name: "js", arguments: { code: "1" }, _meta: { "moss/level": "ask-risky" } });
    assert.equal(firstReply(again), mossGuide());
  } finally {
    mcp.close();
  }
});

test("the guide a js call reads from agent.documentation follows the call's level in MOSS mode", async () => {
  const mcp = await connect();
  try {
    const short = await mcp.request("tools/call", { name: "js", arguments: { code: "nodeRepl.write(agent.documentation.get('confirmation'))" }, _meta: { "moss/level": "automatic" } });
    assert.equal(textOf(short).endsWith(automaticConfirmationParagraph()), true);
    const full = await mcp.request("tools/call", { name: "js", arguments: { code: "nodeRepl.write(agent.documentation.get('confirmation'))" } });
    assert.equal(firstReply(full), mossGuide());
    assert.equal(full.result.content.at(-1).text, mossFullConfirmationParagraph());
  } finally {
    mcp.close();
  }
});

test("Codex mode is unchanged: no level texts, and the guide ignores moss/level", async () => {
  assert.equal(guideFor("codex", { level: "automatic" }), guideFor("codex"));
  assert.equal(guideFor("codex").includes(confirmationParagraph()), true);
  const mcp = await connect({ host: null });
  try {
    const list = await mcp.request("tools/list");
    for (const tool of list.result.tools) assert.equal(JSON.stringify(tool).includes(LEVEL_KEY), false, tool.name);
    assert.equal(list.result.tools.find((tool) => tool.name === "js").description, MOSS_JS_DESCRIPTION);
    const first = await mcp.request("tools/call", { name: "js", arguments: { code: "nodeRepl.write('x')" }, _meta: { "moss/level": "automatic" } });
    assert.equal(firstReply(first), guideFor("codex"));
  } finally {
    mcp.close();
  }
});

test("every session's tool list carries the whole guide, not only the first reply", async () => {
  // The tool list carries the guide even when the session's first call has already shown it.
  const mcp = await connect();
  try {
    await mcp.js("nodeRepl.write('first')");
    const second = await mcp.js("nodeRepl.write('second')");
    assert.equal(textOf(second), "second");
    const list = await mcp.request("tools/list");
    const js = list.result.tools.find((tool) => tool.name === "js");
    const guide = mossGuide();
    for (const text of [js.description, js._meta[LEVEL_KEY]["*"]]) {
      assert.equal(text.includes(guide), true);
      assert.match(text, /app\.click\(target\)/);
      assert.match(text, /### Steps that need the user/);
    }
    assert.equal(js._meta[LEVEL_KEY].automatic.includes(mossGuide("automatic")), true);
    assert.match(js._meta[LEVEL_KEY].automatic, /app\.click\(target\)/);
    assert.ok(js.description.length <= 8192 && js._meta[LEVEL_KEY].automatic.length <= 8192);
  } finally {
    mcp.close();
  }
});

test("Codex mode's js description is still the shared description alone", async () => {
  const mcp = await connect({ host: null });
  try {
    const list = await mcp.request("tools/list");
    const description = list.result.tools.find((tool) => tool.name === "js").description;
    assert.equal(description, MOSS_JS_DESCRIPTION);
    assert.equal(description.includes("### Steps that need the user"), false);
  } finally {
    mcp.close();
  }
});

test("every MOSS description fits with the host's enabled features and explains how to check the result", () => {
  for (const browserOnly of [false, true]) for (const access of [false, true]) {
    for (const modules of [false, true]) for (const extension of [false, true]) {
      for (const text of Object.values(mossDescriptionByLevel(browserOnly, access, modules, extension))) {
        assert.ok(text.length <= 8192, `${text.length} characters`);
        assert.match(text, /nodeRepl\.write\(await tab\.snapshot\(\)\)/);
        assert.match(text, /await tab\.wait\(\{ selector \}\)/);
        assert.equal(text.includes("await app.getAXState()"), !browserOnly);
        assert.equal(text.includes('const chrome = await cua.getApp("Google Chrome")'), !browserOnly);
        assert.equal(text.includes("@@"), false);
      }
    }
  }
});
