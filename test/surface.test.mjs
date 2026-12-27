import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { createReplSession, redactSource } from "../src/repl/session.mjs";
import { validateToolArgs, InvalidParams } from "../src/repl/validate.mjs";
import { Sky } from "../src/sky.mjs";

function sky() {
  return new Sky(createMemoryBackend(), { sleep: async () => {}, now: () => 0 });
}

async function call(local, name, args, extra = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const parser = createFrameParser((message) => messages.push(message));
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({ input, output, sky: local });
  input.write(encodeMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args, ...extra },
  }));
  const deadline = Date.now() + 4000;
  while (!messages.some((message) => message.id === 1) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  attached.close();
  return messages.find((message) => message.id === 1);
}

test("js schema rejects unknown fields, bad types, and an empty title", () => {
  assert.throws(() => validateToolArgs("js", { script: "1" }), (error) => {
    assert.equal(error instanceof InvalidParams, true);
    assert.equal(error.message, "js: unknown field `script`, expected one of `title`, `code`, `timeout_ms`");
    return true;
  });
  assert.throws(() => validateToolArgs("js", {}), /js: missing field `code`/);
  assert.throws(() => validateToolArgs("js", { code: 123 }), /js: invalid type: integer `123`, expected a string/);
  assert.throws(() => validateToolArgs("js", { code: "1", title: "" }), /js: title must be non-empty/);
  assert.throws(() => validateToolArgs("js", { code: "1", timeout_ms: 0 }), /js: timeout_ms takes a positive whole number of milliseconds\./);
  assert.throws(() => validateToolArgs("js", { code: "1", timeout_ms: 1.5 }), /js: timeout_ms takes a positive whole number of milliseconds\./);
  assert.throws(() => validateToolArgs("js", { code: "1", timeout_ms: "100" }), /js: timeout_ms takes a positive whole number of milliseconds\./);
  assert.equal(validateToolArgs("js", { code: "1", title: "t".repeat(81) }).title.length, 81);
  assert.throws(() => validateToolArgs("js_reset", { x: 1 }), /js_reset: unknown field `x`, there are no fields/);
  assert.throws(() => validateToolArgs("turn_ended", {}), /turn_ended: missing field `hook_event_name`/);
  assert.throws(() => validateToolArgs("turn_ended", { hook_event_name: "Stop", session_id: "s", turn_id: "t", extra: 1 }), /turn_ended: unknown field `extra`/);
});

test("tools/list hides turn_ended and js_add_node_module_dir", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const parser = createFrameParser((message) => messages.push(message));
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({ input, output, sky: sky() });
  input.write(encodeMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const tools = messages.find((message) => message.id === 2).result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), ["js", "js_add_node_module_dir", "js_reset", "turn_ended"]);
  assert.deepEqual(tools.find((tool) => tool.name === "turn_ended")._meta.ui.visibility, []);
  assert.equal(tools.find((tool) => tool.name === "js_add_node_module_dir")._meta, undefined);
  assert.equal(tools.find((tool) => tool.name === "js_add_node_module_dir").inputSchema.properties.path.description, "Absolute path of a folder named node_modules.");
  assert.deepEqual(tools.find((tool) => tool.name === "js_reset").annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  assert.deepEqual(tools[0].annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  const init = await call(sky(), "nope_tool", {});
  assert.equal(init.result.isError, true);
  assert.equal(init.result.content[0].text, "unknown tool: nope_tool");
  const bad = await call(sky(), "js", { code: 123 });
  assert.equal(bad.error.code, -32602);
  assert.match(bad.error.message, /expected a string/);
  attached.close();
});

test("js_reset and turn_ended give their short replies", async () => {
  const local = sky();
  local.overlay = { active: true, pill: true };
  local.clipboardDirty = { text: "dirty" };
  const reset = await call(local, "js_reset", {});
  assert.equal(reset.result.content[0].text, "js kernel reset");
  const ended = await call(local, "turn_ended", { hook_event_name: "Stop", session_id: "s", turn_id: "t" });
  assert.equal(ended.result.content[0].text, "{}");
  assert.equal(local.overlay.active, false);
  const again = await call(local, "turn_ended", { hook_event_name: "Interrupt", session_id: "s", turn_id: "t" });
  assert.equal(again.result.content[0].text, "{}");
  const dir = await mkdtemp(path.join(tmpdir(), "opensky-nm-"));
  const missing = await call(local, "js_add_node_module_dir", { path: path.join(dir, "nope") });
  assert.equal(missing.error.code, -32602);
  assert.match(missing.error.message, /path must name a node_modules directory/);
  const real = path.join(dir, "node_modules");
  await mkdir(real);
  const added = await call(local, "js_add_node_module_dir", { path: real });
  assert.equal(added.result.isError, false);
});

test("the kernel sandbox drops sky and process and blocks code generation", async () => {
  const session = await createReplSession(sky());
  try {
  const names = await session.eval("nodeRepl.write([typeof cua, typeof agent, typeof sky, typeof process, typeof require, typeof module, typeof exports, typeof __filename, typeof __dirname, typeof tmpDir].join(','))");
  assert.equal(names.text, "object,object,undefined,undefined,undefined,undefined,undefined,undefined,undefined,string");
  assert.match(names.intro, /### Steps that need the user/);
  const frozen = await session.eval("nodeRepl.write(String(Object.isFrozen(nodeRepl)) + ' ' + nodeRepl.env.OPENSKY_SURFACES + ' ' + Object.keys(nodeRepl.env).join(','))");
  assert.equal(frozen.text, "true browser,computer OPENSKY_SURFACES");
  assert.equal(frozen.intro, null);
  const generated = await session.eval("try { eval('1') } catch (e) { nodeRepl.write(e.message) }");
  assert.equal(generated.text, "Code generation from strings disallowed for this context");
  const blocked = await session.eval("try { await import('node:process') } catch (e) { nodeRepl.write(e.message) }");
  assert.equal(blocked.text, 'Importing module "node:process" is not allowed in this runtime');
  const bareProcess = await session.eval("try { await import('process') } catch (e) { nodeRepl.write(e.message) }");
  assert.equal(bareProcess.text, 'Importing module "process" is not allowed in this runtime');
  const crypto = await session.eval("const { randomUUID } = await import('node:crypto'); nodeRepl.write(typeof randomUUID)");
  assert.equal(crypto.text, "function");
  const bareCrypto = await session.eval("const { webcrypto } = await import('crypto'); nodeRepl.write(typeof webcrypto)");
  assert.equal(bareCrypto.text, "object");
  const http = await session.eval("const http = await import('node:http'); nodeRepl.write(typeof http.request)");
  assert.equal(http.text, "function");
  const missingBuiltin = await session.eval("try { await import('node:nosuch') } catch (e) { nodeRepl.write(e.message) }");
  assert.equal(missingBuiltin.text, "No such built-in module: node:nosuch");
  const missingPackage = await session.eval("try { await import('lodash') } catch (e) { nodeRepl.write(e.message) }");
  assert.equal(missingPackage.text, "Module not found: lodash");
  const hosts = await session.eval("try { await import('file:///etc/hosts') } catch (e) { nodeRepl.write(e.message) }");
  assert.equal(hosts.text, 'Unsupported import specifier "file:///etc/hosts" in this runtime. Only .js and .mjs files are supported.');
  const dir = await mkdtemp(path.join(tmpdir(), "opensky-imp-"));
  const modFile = path.join(dir, "marker.mjs");
  await writeFile(modFile, "export const marker = 7;\n");
  const loaded = await session.eval(`const mod = await import(${JSON.stringify(pathToFileURL(modFile).href)}); nodeRepl.write(String(mod.marker))`);
  assert.equal(loaded.text, "7");
  const dataUrl = await session.eval("try { await import('data:text/javascript,export default 1') } catch (e) { nodeRepl.write(e.message) }");
  assert.equal(dataUrl.text, 'Unsupported import specifier "data:text/javascript,export default 1" in this runtime. Use a package name like "lodash" or "@scope/pkg", or a relative/absolute/file:// .js/.mjs path.');
  const remote = await session.eval("try { await import('https://example.com/x.mjs') } catch (e) { nodeRepl.write(e.message) }");
  assert.equal(remote.text, 'Unsupported import specifier "https://example.com/x.mjs" in this runtime. Use a package name like "lodash" or "@scope/pkg", or a relative/absolute/file:// .js/.mjs path.');
  const absDir = await mkdtemp(path.join(tmpdir(), "osk-impt-"));
  const absolute = path.join(absDir, "m1.mjs");
  await writeFile(absolute, "export const v = 4;\n");
  const nestedHttp = path.join(absDir, "usehttp.mjs");
  await writeFile(nestedHttp, "import http from 'node:http';\nexport const kind = typeof http.request;\n");
  const nestedProc = path.join(absDir, "useproc.mjs");
  await writeFile(nestedProc, "import 'node:process';\nexport const nope = 1;\n");
  const fromAbs = await session.eval(`const absMod = await import(${JSON.stringify(absolute)}); nodeRepl.write(String(absMod.v))`);
  assert.equal(fromAbs.text, "4");
  const fromHttp = await session.eval(`const httpMod = await import(${JSON.stringify(nestedHttp)}); nodeRepl.write(httpMod.kind)`);
  assert.equal(fromHttp.text, "function");
  const fromProc = await session.eval(`try { await import(${JSON.stringify(nestedProc)}) } catch (e) { nodeRepl.write(e.message) }`);
  assert.equal(fromProc.text, 'Importing module "node:process" is not allowed in this runtime');
  const nm = path.join(absDir, "node_modules");
  const pkg = path.join(nm, "oskpkg");
  await mkdir(pkg, { recursive: true });
  await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: "oskpkg", type: "module", exports: { ".": "./index.mjs" } }));
  await writeFile(path.join(pkg, "index.mjs"), "export const n = 1;\n");
  await session.addModuleDir?.(nm);
  const subpath = await session.eval("try { await import('oskpkg/package.json') } catch (e) { nodeRepl.write(e.message) }");
  assert.match(subpath.text, /Package subpath '\.\/package.json' is not defined by "exports"/);
  const cjsDir = path.join(nm, "oskcjs");
  await mkdir(cjsDir);
  await writeFile(path.join(cjsDir, "package.json"), JSON.stringify({ name: "oskcjs", main: "index.js" }));
  await writeFile(path.join(cjsDir, "index.js"), "module.exports = { v: 'pkg-cjs' };\n");
  const cjs = await session.eval("const cjsPkg = await import('oskcjs'); nodeRepl.write(['v' in cjsPkg, cjsPkg.default.v].join('|'))");
  assert.equal(cjs.text, "false|pkg-cjs");
  const esmFile = path.join(absDir, "m2.js");
  await writeFile(esmFile, "export const v = 'file-js';\n");
  const esmJs = await session.eval(`const m2mod = await import(${JSON.stringify(esmFile)}); nodeRepl.write(['v' in m2mod, m2mod.v].join('|'))`);
  assert.equal(esmJs.text, "true|file-js");
  const cjsFile = path.join(absDir, "m3.cjs");
  const jsonFile = path.join(absDir, "data.json");
  await writeFile(cjsFile, "module.exports = 1;\n");
  await writeFile(jsonFile, "{}\n");
  const cjsPath = await session.eval(`try { await import(${JSON.stringify(cjsFile)}) } catch (e) { nodeRepl.write(e.message) }`);
  assert.equal(cjsPath.text, `Unsupported import specifier ${JSON.stringify(cjsFile)} in this runtime. Only .js and .mjs files are supported.`);
  const jsonPath = await session.eval(`try { await import(${JSON.stringify(jsonFile)}) } catch (e) { nodeRepl.write(e.message) }`);
  assert.equal(jsonPath.text, `Unsupported import specifier ${JSON.stringify(jsonFile)} in this runtime. Only .js and .mjs files are supported.`);
  await session.eval("const out = 1");
  const redeclared = await session.eval("const out = 2; nodeRepl.write(String(out))");
  assert.match(redeclared.text, /Warning: out was declared with const; use let for reassignable variables\.\n2/);
  const meta = await session.eval("nodeRepl.write(JSON.stringify(nodeRepl.requestMeta))", { meta: { b: 1, a: 2 } });
  assert.equal(meta.text, '{"a":2,"b":1}');
  const plain = await session.eval("throw new Error('plain boom')");
  assert.equal(plain.text, "plain boom");
  assert.equal(plain.isError, true);
  const objectThrow = await session.eval("throw { code: 1 }");
  assert.equal(objectThrow.text, "[object Object]");
  const syntax = await session.eval("let x = ;");
  assert.equal(syntax.text, "[1:8-1:9]: Unexpected token: ';'");
  } finally {
    await session.close();
  }
});

test("a timeout resets the kernel and the next cell shows the docs again", async () => {
  const session = await createReplSession(sky());
  try {
  await session.eval("const marker = 4");
  const timed = await session.eval("while (true) {}", { timeoutMs: 200 });
  assert.equal(timed.text, "js execution timed out after 0.2 s. The script stopped and its JavaScript names were cleared. Check the current state before repeating any action.");
  assert.equal(timed.errorCode, "execution_timeout");
  const next = await session.eval("nodeRepl.write(String(typeof marker))");
  assert.equal(next.text, "undefined");
  assert.match(next.intro, /## Apps on this Mac/);
  } finally {
    await session.close();
  }
});

test("cua errors are plain messages and a bad getApp is in realm", async () => {
  const session = await createReplSession(sky(), { elicit: async () => true });
  try {
  const badApp = await session.eval("try { await cua.getApp(1) } catch (e) { nodeRepl.write([e instanceof Error, e.message].join('|')) }");
  assert.equal(badApp.text, "true|macOS getApp requires an app name, path, or bundle ID.");
  const badState = await session.eval("try { await cua.computer.get_app_state({}) } catch (e) { nodeRepl.write(e.message) }");
  assert.equal(badState.text, "get_app_state needs app as a plain string property");
  const missing = await session.eval("try { await cua.getApp('NoSuchApp12345') } catch (e) { nodeRepl.write([e instanceof Error, e.message].join('|')) }");
  assert.equal(missing.text, "false|Invalid app: NoSuchApp12345");
  const clicked = await session.eval("try { const app = await cua.getApp('Notes'); await app.click(99999) } catch (e) { nodeRepl.write([e instanceof Error, e.message].join('|')) }");
  assert.equal(clicked.text, "false|99999 is not an element number in the latest list. Refresh with app.getAXState({ disableDiffing: true }) and choose a current number.");
  for (const [call, expected] of [
    ["app.paste(3, {format:'text'})", "Pass the text to paste as a string."],
    ["app.paste('abc')", 'Pass format as "text", "md" or "html".'],
    ["app.selectText(1, '')", "Pass non-empty text to selectText after the element number."],
  ]) {
    const result = await session.eval(`try { const app = await cua.getApp('Notes'); await ${call} } catch (e) { nodeRepl.write(e.message) }`);
    assert.equal(result.text, expected);
  }
  const rpc = await session.eval("try { await nodeRepl.rpc('nope', {}) } catch (e) { nodeRepl.write(e.message) }");
  assert.equal(rpc.text, "Trusted RPC service is not configured: nope");
  const listed = await session.eval("const apps = await cua.listApps(); nodeRepl.write(String(typeof apps[0].lastUsedDate))");
  assert.equal(listed.text, "number");
  const state = await session.eval("const s = await cua.computer.get_app_state({ app: 'Notes' }); nodeRepl.write([typeof s.app, typeof s.screenshot.url, typeof s.text, Object.keys(s).sort().join(',')].join('|'))");
  assert.equal(state.text, "string|string|string|app,screenshot,text");
  const printed = await session.eval("const shown = await cua.computer.get_app_state({ app: 'Notes' }); const marks = Object.getOwnPropertySymbols(shown).concat(Object.getOwnPropertySymbols(shown.screenshot)).map(String).join(','); nodeRepl.write('MARKS=' + marks + '\\n'); nodeRepl.write(shown)");
  assert.match(printed.text, /^MARKS=\n/);
  assert.equal((printed.text.match(/proto0: Object \{/g) || []).length, 2);
  assert.equal(printed.text.includes("Symbol(nodejs.util.inspect.custom)"), false);
  } finally {
    await session.close();
  }
});

test("cell output keeps stacks, skips truncation, and honors emit false", async () => {
  const session = await createReplSession(sky(), { elicit: async () => true });
  try {
    const intro = await session.eval("nodeRepl.write('ready')");
    assert.match(intro.intro, /## Apps on this Mac/);
    assert.match(intro.intro, /### Finding apps/);
    assert.match(intro.intro, /### Acting/);
    assert.match(intro.intro, /Browsers are not available in a js call yet/);
    assert.match(intro.intro, /### Steps that need the user/);
    assert.equal(intro.intro.includes("Example 1"), false);
    const printed = await session.eval("nodeRepl.write('a'); nodeRepl.write('b'); console.log('c')");
    assert.equal(printed.text, "abc");
    const own = await session.eval("const error = new Error('x'); nodeRepl.write(Object.getOwnPropertyNames(error).filter((key) => key === 'stack' || key === 'message').sort().join(','))");
    assert.equal(own.text, "message,stack");
    const click = await session.eval("const app = await cua.getApp('Notes'); nodeRepl.write(String(await app.click(2)))");
    assert.equal(click.text, "undefined");
    const quiet = await session.eval("const notesApp = await cua.getApp('Notes'); await notesApp.getAXStateAndScreenshot({ emit: false }); nodeRepl.write('quiet')");
    assert.equal(quiet.text, "quiet");
    assert.equal(quiet.images.length, 0);
    const loud = await session.eval("const loudApp = await cua.getApp('Notes'); await loudApp.getAXStateAndScreenshot(); nodeRepl.write('loud')");
    assert.equal(loud.images.length > 0, true);
    const blocked = await session.eval("await import('node:process')");
    assert.equal(blocked.errorKind, "import_error");
    const names = await session.eval("nodeRepl.write(Object.getOwnPropertyNames(globalThis).join(','))");
    if (process.versions.bun) {
      // JavaScriptCore lists the keys of a vm context in its own order, so the key-order checks
      // below only hold on V8. The names themselves are still checked.
      console.log("SKIPPED ROW PART: globalThis key order in the kernel is checked on V8 only");
      const hidden = await session.eval("globalThis.__sig = 1; nodeRepl.write(String(Object.getOwnPropertyNames(globalThis).includes('cua') && Object.getOwnPropertyNames(globalThis).includes('__sig') && !Object.getOwnPropertyNames(globalThis).includes('revive')))");
      assert.equal(hidden.text, "true");
    } else {
      // What a call adds stands together, in the order it was added, and nothing of the kernel's own is moved or added by it. Where that
      // group stands is Node's: Node 22 lists it before `global`, Node 26 after the last of the kernel's names.
      const kernels = names.text.split(",");
      const added = ["__sig", "__shape", "__err", "__try", "__later"];
      await session.eval("globalThis.__sig = 1; globalThis.__shape = 2; globalThis.__err = 3; globalThis.__try = 4;");
      const listed = (await session.eval("globalThis.__later = 1; nodeRepl.write(Object.getOwnPropertyNames(globalThis).join(','))")).text.split(",");
      const before = [...kernels.slice(0, kernels.indexOf("global")), ...added, ...kernels.slice(kernels.indexOf("global"))];
      const last = [...kernels, ...added];
      const node = Number(process.versions.node.split(".")[0]);
      if (node <= 22) assert.deepEqual(listed, before);
      else if (node >= 26) assert.deepEqual(listed, last);
      else assert.deepEqual(listed, listed.at(-1) === "__later" ? last : before);
      assert.equal(kernels.includes("revive"), false);
      assert.ok(kernels.indexOf("agent") < kernels.indexOf("cua"));
    }
    const realm = await session.eval("const realmApp = await cua.getApp('Notes'); const state = await cua.getState(); nodeRepl.write([realmApp.click instanceof Function, state.browsers instanceof Array, state.apps instanceof Array, state.browsers[0].tabs instanceof Array, state.browsers[0].tabs.length].join('|'))");
    assert.equal(realm.text, "true|true|true|true|0");
    const ordered = await session.eval("nodeRepl.write('before'); const opened = await cua.getApp('Notes'); nodeRepl.write('after')");
    assert.equal(ordered.output[0].text, "before");
    assert.match(ordered.output[1].text, /Window:/);
    assert.equal(ordered.output[2].text, "after");
    const order = ["console", "SharedArrayBuffer", "WebAssembly", "agent", "cua", "global", "Buffer", "URL", "atob", "btoa", "nodeRepl", "tmpDir"];
    const positions = order.map((name) => names.text.split(",").indexOf(name));
    assert.equal(positions.every((index) => index >= 0), true);
    if (!process.versions.bun) assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  } finally {
    await session.close();
  }
});

test("timeout redaction renames locals and keeps the call formatting", () => {
  const source = 'nodeRepl.write("hello"); await new Promise((resolve) => setTimeout(resolve, 8000)); nodeRepl.write("x");';
  assert.equal(
    redactSource(source),
    'nodeRepl.write(""); await new Promise((id0) => setTimeout(id0, 8000)); nodeRepl.write("");',
  );
});

test("null code is a JSON-RPC type error and empty code is rejected", async () => {
  assert.throws(() => validateToolArgs("js", { code: null }), /js: invalid type: null, expected a string/);
  const rejected = await call(sky(), "js", { code: "" });
  assert.equal(rejected.result.isError, true);
  assert.equal(rejected.result.content[0].text, "js expects non-empty JavaScript source");
  assert.equal(rejected.result._meta, undefined);
  const invalid = await call(sky(), "js", { code: null });
  assert.equal(invalid.error.code, -32602);
  assert.equal(invalid.error.message, "js: invalid type: null, expected a string");
});

test("a minimized window defers the focus line until the next read", async () => {
  const backend = createMemoryBackend();
  const local = new Sky(backend, { sleep: async () => {}, now: () => 0 });
  const first = await local.get_app_state({ app: "Notes", capture: false });
  assert.match(first.text, /The focused UI element is/);
  backend.configure("Notes", { minimized: true, frontmost: true, focusedIndex: null });
  const second = await local.get_app_state({ app: "Notes", capture: false });
  assert.match(second.text, /no change/i);
  assert.equal(second.text.includes("The focused UI element is"), false);
  assert.equal(backend.snapshot("Notes").minimized, false);
  const third = await local.get_app_state({ app: "Notes", capture: false });
  assert.match(third.text, /no change/i);
  assert.match(third.text, /The focused UI element is/);
});
