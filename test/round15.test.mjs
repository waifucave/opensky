import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { toMacCombo } from "../src/keys.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { createReplSession, trimCellError } from "../src/repl/session.mjs";
import { htmlToPlain, markdownToHtml, markdownToPlain, preserveEdgeSpaces } from "../src/rich-text.mjs";
import { Sky } from "../src/sky.mjs";
import { canonicalAction } from "../src/tree.mjs";
import { resolveCachedElement } from "../src/element-cache.mjs";
import { formatTree } from "../src/tree.mjs";
import { applyFieldKey, caretAfter, resolveInsertCaret, scrollOutcome, selectFocusPlan, shiftedKeypadResult, typedLanded, webTreeNeedsRetry } from "../src/typing-policy.mjs";

function sky() {
  return new Sky(createMemoryBackend(), { sleep: async () => {}, now: () => 0 });
}

test("newline-delimited JSON is accepted and answered in the same framing", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  let raw = "";
  const parser = createFrameParser((message) => messages.push(message));
  output.on("data", (chunk) => {
    raw += chunk.toString("utf8");
    parser(chunk);
  });
  const attached = await attachMcp({ input, output, sky: sky() });
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(messages[0].id, 1);
  assert.equal(messages[0].result.serverInfo.name, "opensky");
  assert.equal(messages[0].result.protocolVersion, "2025-06-18");
  const js = messages.find((message) => message.id === 2).result.tools.find((tool) => tool.name === "js");
  assert.match(js.description, /operates native Mac apps/);
  assert.equal(js.inputSchema.properties.timeout_ms.type, "integer");
  assert.equal(js.inputSchema.additionalProperties, false);
  assert.equal(raw.includes("Content-Length"), false);
  assert.equal(raw.trim().startsWith("{"), true);
  attached.close();
});

test("Content-Length frames still round-trip", () => {
  const messages = [];
  const parser = createFrameParser((message, meta) => messages.push({ message, meta }));
  const frame = encodeMessage({ jsonrpc: "2.0", id: 7, method: "ping" });
  parser(frame.subarray(0, 8));
  parser(frame.subarray(8));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].message.id, 7);
  assert.equal(messages[0].meta.framing, "content-length");
});

test("a multi-line await cell runs in order and does not leak the prompt", async () => {
  const session = await createReplSession(sky());
  const value = await session.eval(`const a = 1
const b = await Promise.resolve(a + 1)
const c = b + 3
nodeRepl.write(String(c))`);
  assert.equal(value.text, "5");
  assert.equal(value.text.includes("NaN"), false);
  const written = await session.eval("nodeRepl.write('| a | | b |\\n| --- | --- |\\n| | |')");
  assert.equal(written.text, "| a | | b |\n| --- | --- |\n| | |");
  const again = await session.eval("nodeRepl.write(String([a, b, c]))");
  assert.equal(again.text, "1,2,5");
  const env = await session.eval("nodeRepl.write([typeof nodeRepl.cwd, typeof nodeRepl.homeDir, typeof nodeRepl.tmpDir, nodeRepl.env.OPENSKY_SURFACES].join(','))");
  assert.equal(env.text, "string,string,string,browser,computer");
  session.close();
});

test("a syntax error is the message and the offending line", async () => {
  const session = await createReplSession(sky());
  const value = await session.eval("syntax {{{");
  assert.equal(value.isError, true);
  assert.equal(value.text, "[1:7-1:8]: Unexpected token: '{'");
  assert.equal(value.text.includes("node:internal"), false);
  assert.equal(value.text.includes("node:vm"), false);
  assert.equal(value.text.includes("session.mjs"), false);
  assert.equal(value.text.includes("file://"), false);
  session.close();
  const trimmed = trimCellError("Uncaught SyntaxError: Unexpected token '{'\n    at makeContextifyScript (node:internal/vm:185:14)\n    at file:///workspace/src/repl/session.mjs:99:16");
  assert.equal(trimmed, "Uncaught SyntaxError: Unexpected token '{'");
});

test("a real caret at 0 wins over a remembered caret", () => {
  assert.equal(resolveInsertCaret({ reported: 0, read: true, remembered: 25 }), 0);
  assert.equal(resolveInsertCaret({ reported: 0, read: false, remembered: 25 }), 25);
  assert.equal(caretAfter("select_text"), -1);
  assert.equal(caretAfter("click"), -1);
  assert.equal(caretAfter("set_value"), -1);
  assert.equal(caretAfter("navigation"), -1);
  const before = `${"a".repeat(25)}`;
  assert.equal(typedLanded({ before, typed: "X", at: 0, actual: `X${before}` }), true);
  assert.equal(typedLanded({ before, typed: "X", at: 25, actual: `X${before}` }), false);
});

test("a shifted Calculator key succeeds when the display changes", () => {
  assert.deepEqual(shiftedKeypadResult({ before: "4×2", after: "4×(2)" }), { ok: true, error: null });
  assert.equal(shiftedKeypadResult({ before: "4×2", after: "4×2" }).error, "type_failed");
});

test("scrolling into the page edge returns success", () => {
  assert.equal(scrollOutcome({ moved: false, current: 1, direction: "down" }), "ok");
  assert.equal(scrollOutcome({ moved: false, current: 0, direction: "up" }), "ok");
  assert.equal(scrollOutcome({ moved: false, current: 0.2, direction: "down" }), "scroll_failed");
  assert.equal(scrollOutcome({ moved: true, current: 1, direction: "down" }), "ok");
});

test("an empty web tree is read again once", () => {
  assert.equal(webTreeNeedsRetry([{ role: "AXWebArea", name: "Page" }]), true);
  assert.equal(webTreeNeedsRetry([{ role: "AXWebArea" }, { role: "AXStaticText", name: "Hello" }]), false);
  assert.equal(webTreeNeedsRetry([{ role: "AXTextArea", name: "Doc", value: "hi" }]), false);
  assert.equal(webTreeNeedsRetry([], { browser: true }), true);
  assert.equal(webTreeNeedsRetry([{ role: "AXTextArea", name: "Doc", value: "hi" }], { browser: false }), false);
  assert.deepEqual(selectFocusPlan({ role: "AXTextArea", alreadyFocused: true }), {
    focus: false, press: false, windowFocus: false, click: false,
  });
  assert.deepEqual(selectFocusPlan({ role: "AXTextArea", inWeb: true }), {
    focus: true, press: false, windowFocus: true, click: true,
  });
});

test("web lines above the window stay ahead of later lines", () => {
  const text = formatTree({
    windowTitle: "Page",
    appName: "Safari",
    window: { width: 800, height: 600 },
    nodes: [
      { index: 0, role: "AXWebArea", name: "Page", parentIndex: null, bounds: { x: 0, y: 0, width: 800, height: 600 } },
      { index: 1, role: "AXStaticText", name: "above", parentIndex: 0, bounds: { x: 0, y: -200, width: 100, height: 20 } },
      { index: 2, role: "AXStaticText", name: "visible", parentIndex: 0, bounds: { x: 0, y: 10, width: 100, height: 20 } },
    ],
  });
  assert.ok(text.indexOf("above") > 0);
  assert.ok(text.indexOf("above") < text.indexOf("visible"));
});

test("back-to-back js calls keep their own writes", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const parser = createFrameParser((message) => messages.push(message));
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({ input, output, sky: sky() });
  const calls = [1, 2, 3, 4].map((n) => `${JSON.stringify({
    jsonrpc: "2.0",
    id: n,
    method: "tools/call",
    params: { name: "js", arguments: { code: `nodeRepl.write("P${n}")` } },
  })}\n`).join("");
  input.write(calls);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const byId = Object.fromEntries(messages.map((message) => [message.id, message.result?.content?.at(-1)?.text]));
  assert.deepEqual(byId, { 1: "P1", 2: "P2", 3: "P3", 4: "P4" });
  attached.close();
});

test("an edited title does not move the cached text element", () => {
  const published = [
    { role: "AXWindow", name: "Doc", alive: true },
    { role: "AXTextArea", name: "Body", identifier: "body", alive: true },
  ];
  const fresh = [
    { index: 0, role: "AXStaticText", name: "Edited" },
    { index: 1, role: "AXWindow", name: "Doc" },
    { index: 2, role: "AXTextArea", name: "Body", identifier: "body" },
  ];
  assert.equal(resolveCachedElement(published, fresh, 1).fromCache, true);
  published[1].alive = false;
  assert.equal(resolveCachedElement(published, fresh, 1).index, 2);
  assert.equal(resolveCachedElement(published, fresh, 1).name, "Body");
});

test("a gone element with nothing of its identity left resolves to nothing, not to what sits at its index", () => {
  const published = [
    { role: "AXWindow", name: "Doc", alive: true },
    { role: "AXButton", name: "Delete", alive: false },
  ];
  const fresh = [
    { index: 0, role: "AXWindow", name: "Doc" },
    { index: 1, role: "AXButton", name: "Send" },
  ];
  assert.equal(resolveCachedElement(published, fresh, 1), null);
});

test("KP_5 then Return in TextEdit is 5 followed by a newline", () => {
  let field = { value: "", caret: 0 };
  field = applyFieldKey(field, "KP_5");
  assert.equal(field.value, "5");
  assert.equal(field.caret, 1);
  field = applyFieldKey(field, "Return");
  assert.equal(field.value, "5\n");
  assert.equal(field.caret, 2);
  const stuck = applyFieldKey({ value: "5", caret: 0 }, "Return");
  assert.equal(stuck.value, "\n5");
});

test("js timeout_ms overrides the 30s default", async () => {
  const session = await createReplSession(sky());
  await session.eval("const marker = 7");
  const timed = await session.eval("await new Promise(() => {})", { timeoutMs: 50 });
  assert.equal(timed.isError, true);
  assert.equal(timed.text, "js execution timed out after 0.05 s. The script stopped and its JavaScript names were cleared. Check the current state before repeating any action.");
  assert.equal(timed.errorCode, "execution_timeout");
  const next = await session.eval("nodeRepl.write(String(typeof marker))");
  assert.equal(next.text, "undefined");
  assert.match(next.intro, /### Steps that need the user/);
  session.close();
});

test("markdown and html paste as rich text instead of raw markup", async () => {
  assert.equal(markdownToHtml("**hi**"), "<strong>hi</strong>");
  assert.equal(markdownToPlain("**hi**"), "hi");
  assert.equal(htmlToPlain("<b>hi</b>"), "hi");
  assert.equal(preserveEdgeSpaces(" <b>H1</b>"), '<span style="white-space:pre"> </span><b>H1</b>');
  assert.equal(preserveEdgeSpaces(" <b>H1</b>").includes("\u00A0"), false);
  assert.equal(preserveEdgeSpaces(" <b>H1</b>").includes("&nbsp;"), false);
  assert.equal(preserveEdgeSpaces("<b>H1</b>"), "<b>H1</b>");
  assert.equal(htmlToPlain(" <b>H1</b>"), " H1");
  assert.equal(markdownToHtml("**hi**").includes("**"), false);
  const backend = createMemoryBackend();
  const local = new Sky(backend, { sleep: async () => {}, now: () => 0 });
  await local.paste({ app: "Notes", text: "**hi**", format: "md" });
  const sets = backend.events.filter((event) => event.type === "clipboard");
  const saved = sets.at(-2);
  assert.equal(saved.text, "hi");
  assert.equal(saved.format, "md");
  assert.equal(saved.html, "<strong>hi</strong>");
  assert.equal(sets.at(-1).text, "original-clipboard");
  await local.paste({ app: "Notes", text: " <b>H1</b>", format: "html" });
  const htmlPaste = backend.events.filter((event) => event.type === "clipboard").at(-2);
  assert.equal(htmlPaste.html, '<span style="white-space:pre"> </span><b>H1</b>');
  assert.equal(htmlPaste.text, " H1");
  await local.paste({ app: "Notes", text: " **H1**", format: "md" });
  const mdPaste = backend.events.filter((event) => event.type === "clipboard").at(-2);
  assert.equal(mdPaste.html, '<span style="white-space:pre"> </span><strong>H1</strong>');
  assert.equal(mdPaste.text, " H1");
  const value = backend.snapshot("Notes").nodes[1].value;
  assert.equal(value.includes("**hi**"), false);
  assert.match(value, /hi/);
});

test("Press and AXPress both perform press", async () => {
  assert.equal(canonicalAction("Press"), "press");
  assert.equal(canonicalAction("AXPress"), "press");
  assert.equal(canonicalAction("show menu"), "show menu");
  assert.equal(canonicalAction("AXShowMenu"), "show menu");
  const backend = createMemoryBackend();
  const local = new Sky(backend, { sleep: async () => {}, now: () => 0 });
  await local.perform_secondary_action({ app: "Notes", element_index: 2, action: "Press" });
  assert.equal(backend.events.some((event) => event.type === "secondary" && event.action === "press"), true);
});

test("keypad names and a tall web area scroll stay inside the window", async () => {
  assert.equal(toMacCombo("KP_5").keys[0].code, 87);
  assert.equal(toMacCombo("KP_Add").keys[0].code, 69);
  assert.equal(toMacCombo("KP_Subtract").keys[0].code, 78);
  assert.equal(toMacCombo("KP_Multiply").keys[0].code, 67);
  assert.equal(toMacCombo("KP_Divide").keys[0].code, 75);
  assert.equal(toMacCombo("KP_Decimal").keys[0].code, 65);
  assert.equal(toMacCombo("KP_Equal").keys[0].code, 81);
  assert.equal(toMacCombo("plus").keys[0].name, "plus");
  const inner = createMemoryBackend();
  const backend = {
    ...inner,
    async tree(app) {
      const snapshot = await inner.tree(app);
      snapshot.nodes.push({
        index: 3,
        role: "AXWebArea",
        name: "Page",
        value: "",
        bounds: { x: 0, y: 4000, width: 80, height: 3000 },
        actions: [],
        states: [],
        depth: 1,
        parentIndex: 0,
      });
      return snapshot;
    },
  };
  const notes = inner.snapshot("Notes");
  const local = new Sky(backend, { sleep: async () => {}, now: () => 0 });
  await local.get_app_state({ app: "Notes" });
  await local.scroll({ app: "Notes", element_index: 3, direction: "down", pages: 1 });
  const scrolled = inner.events.filter((event) => event.type === "scroll").at(-1);
  assert.equal(scrolled.elementIndex, 3);
  assert.ok(scrolled.y < notes.window.screenY + notes.window.height);
  assert.ok(scrolled.y >= notes.window.screenY);
});

