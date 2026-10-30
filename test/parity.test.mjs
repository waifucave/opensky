import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { orderListedApps } from "../src/listed-apps.mjs";
import { redactSource, createReplSession } from "../src/repl/session.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { Sky } from "../src/sky.mjs";
import { assignStableIds, diffTrees, formatTree } from "../src/tree.mjs";

const fixtureDir = new URL("./parity/", import.meta.url);

async function fixtures() {
  const names = (await readdir(fixtureDir)).filter((name) => name.endsWith(".json")).sort();
  const loaded = [];
  for (const name of names) {
    loaded.push(JSON.parse(await readFile(new URL(name, fixtureDir), "utf8")));
  }
  return loaded;
}

function renderFixture(fixture) {
  const snapshot = assignStableIds({
    appName: fixture.appName,
    windowTitle: fixture.windowTitle,
    focusedIndex: fixture.focusedDriverIndex ?? fixture.focusedIndex,
    nodes: fixture.nodes,
  }, null);
  return formatTree(snapshot);
}

test("golden parity fixtures stay green", async () => {
  const loaded = await fixtures();
  assert.equal(loaded.length >= 5, true);

  const textedit = loaded.find((item) => item.id === "textedit-tree");
  const texteditText = renderFixture(textedit);
  for (const snippet of textedit.contains) assert.match(texteditText, new RegExp(snippet.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  for (const snippet of textedit.absent) assert.equal(texteditText.includes(snippet), false, snippet);
  const indexes = [...texteditText.matchAll(/^\t*(\d+) /gm)].map((match) => Number(match[1]));
  const unique = [...new Set(indexes)].sort((a, b) => a - b);
  assert.deepEqual(unique, unique.map((_, index) => unique[0] + index));

  const calculator = loaded.find((item) => item.id === "calculator-tree");
  const calculatorText = renderFixture(calculator);
  for (const snippet of calculator.contains) assert.match(calculatorText, new RegExp(snippet.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  for (const snippet of calculator.absent) assert.equal(calculatorText.includes(snippet), false, snippet);
  assert.ok(calculatorText.indexOf(calculator.toolbarAfter) < calculatorText.search(/^\t\d+ toolbar$/m));
  assert.match(calculatorText, /^\t+\d+ container$/m);
  assert.match(calculatorText, /The focused UI element is \d+ scroll area/);

  const noChange = loaded.find((item) => item.id === "no-change-focus");
  const focused = {
    windowTitle: "te.rtf",
    appName: "TextEdit",
    focusedIndex: 2,
    nodes: [
      { index: 0, role: "AXWindow", name: "te.rtf", parentIndex: null, depth: 0 },
      { index: 2, role: "AXTextArea", name: "", identifier: "body", value: "hello", parentIndex: 0, depth: 1, states: ["settable"] },
    ],
  };
  const withFocus = diffTrees(assignStableIds(focused, null), assignStableIds(focused, null), { omitFocus: false });
  const withoutFocus = diffTrees(assignStableIds({ ...focused, focusedIndex: null }, null), assignStableIds({ ...focused, focusedIndex: null }, null), { omitFocus: true });
  assert.equal(withFocus.text.startsWith(noChange.withFocus), true, withFocus.text);
  assert.equal(withoutFocus.text, noChange.withoutFocus);
  assert.equal(withoutFocus.text.includes("focused"), false);

  const listed = loaded.find((item) => item.id === "list-apps");
  const ordered = orderListedApps(listed.apps);
  assert.deepEqual(ordered.map((app) => app.displayName).sort(), listed.apps.map((app) => app.displayName).sort());
  const finder = ordered.find((app) => app.displayName === "Finder");
  assert.equal(finder.useCount, listed.finder.useCount);
  assert.equal(finder.lastUsedDate, listed.finder.lastUsedDate);
  const [before, after] = listed.runningBefore;
  assert.ok(ordered.findIndex((app) => app.displayName === before) < ordered.findIndex((app) => app.displayName === after));
  for (const app of listed.apps) {
    const found = ordered.find((item) => item.displayName === app.displayName);
    assert.equal(found.useCount, app.useCount);
    assert.equal(found.isRunning, app.isRunning);
  }

  const repl = loaded.find((item) => item.id === "repl");
  assert.equal(
    redactSource('nodeRepl.write("hello"); await new Promise((resolve) => setTimeout(resolve, 8000)); nodeRepl.write("x");'),
    repl.redacted,
  );

  const sky = new Sky(createMemoryBackend(), { sleep: async () => {}, now: () => 0 });
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const parser = createFrameParser((message) => messages.push(message));
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({ input, output, sky });
  async function call(id, params) {
    input.write(encodeMessage({ jsonrpc: "2.0", id, method: "tools/call", params }));
    const deadline = Date.now() + 8000;
    while (!messages.some((message) => message.id === id) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  await call(1, { name: "js", arguments: { code: "nodeRepl.write('a'); nodeRepl.write('b'); console.log('c')" } });
  await call(2, { name: "js", arguments: { code: "while (true) {}", timeout_ms: 200 } });
  await call(5, { name: "js", arguments: { code: "await cua.getApp('NoSuchApp12345')" } });
  attached.close();
  const session = await createReplSession(new Sky(createMemoryBackend(), { sleep: async () => {}, now: () => 0 }), { elicit: async () => true });
  const lengths = await session.eval("const app = await cua.getApp('Notes'); nodeRepl.write([app.getAXState.length, app.click.length, app.scroll.length].join(','))");
  const meta = await session.eval("nodeRepl.write(Object.keys(nodeRepl.requestMeta).join(','))", {
    meta: { "codex/sandbox-state-meta": { leaked: true }, callId: "c" },
  });
  await session.close();
  assert.equal(lengths.text, `${repl.methodLengths.getAXState},${repl.methodLengths.click},${repl.methodLengths.scroll}`);
  assert.equal(meta.text.split(",").includes(repl.hiddenMeta), false);
  const byId = (id) => messages.find((message) => message.id === id);
  const texts = (id) => (byId(id)?.result?.content ?? []).filter((item) => item.type === "text").map((item) => item.text);
  assert.equal(texts(1).filter((text) => text === repl.consoleText).length, 1);
  assert.equal(texts(1).includes("a") && texts(1).includes("b"), false);
  assert.equal(texts(2).includes(repl.timeoutText), true);
  assert.equal(byId(2).result.isError, true);
  assert.deepEqual(Object.keys(byId(5).result._meta["codex/toolSurface"]), repl.toolSurfaceKeys);
});
