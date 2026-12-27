import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { isOmittedNonRunning, orderListedApps } from "../src/listed-apps.mjs";
import { redactSource, createReplSession } from "../src/repl/session.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { createDispatch } from "../src/cua.mjs";
import { Sky } from "../src/sky.mjs";
import { assignStableIds, diffTrees } from "../src/tree.mjs";

function driverSourceHasMenuCap(source) {
  return source.includes("menuCap") || source.includes("nodes.count < 64");
}

test("the renderer, the app list, the driver source and the REPL keep their behaviour", async () => {
  const hiddenNodes = [
    { index: 0, role: "AXWindow", name: "te.rtf", url: "file:///tmp/te.rtf", parentIndex: null, depth: 0, actions: [], states: [] },
    { index: 1, role: "AXTextArea", name: "", identifier: "First Text View", value: "OPENSKY SCRATCH\nline two", parentIndex: 0, depth: 1, actions: [], states: ["settable"] },
    { index: 2, role: "AXCloseButton", name: "", parentIndex: 0, depth: 1, actions: [], states: [] },
  ];
  const visibleTree = assignStableIds({
    appName: "TextEdit",
    windowTitle: "te.rtf",
    hidden: false,
    focusedIndex: 1,
    nodes: hiddenNodes,
  }, null);
  const hiddenTree = assignStableIds({
    appName: "TextEdit",
    windowTitle: "te.rtf",
    hidden: true,
    focusedIndex: 1,
    nodes: hiddenNodes,
  }, visibleTree);
  const hiddenDiff = diffTrees(visibleTree, hiddenTree);
  assert.match(hiddenDiff.text, /The following is a diff from the previous accessibility tree for Window: "te\.rtf"/);
  assert.match(hiddenDiff.text, /~0 dialog te\.rtf, URL: file:\/\/\/tmp\/te\.rtf, Secondary Actions: Raise/);
  assert.match(hiddenDiff.text, /The focused UI element is \d+ text entry area \(settable\) ID: First Text View, Value: OPENSKY SCRATCH\nline two/);

  assert.equal(driverSourceHasMenuCap(await readFile(new URL("../drivers/macos/SkyDriver.swift", import.meta.url), "utf8")), false);

  const noChange = {
    withFocus: "There has been no change in the accessibility tree for Window: \"te.rtf\".\nThe focused UI element is",
    withoutFocus: "There has been no change in the accessibility tree for Window: \"te.rtf\".",
  };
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

  const listed = JSON.parse(await readFile(new URL("./fixtures/list-apps.json", import.meta.url), "utf8"));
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
  const visible = orderListedApps(listed.apps.filter((app) => !isOmittedNonRunning(app)));
  assert.deepEqual(visible.map((app) => app.displayName), listed.kept);
  assert.deepEqual(listed.apps.filter((app) => isOmittedNonRunning(app)).map((app) => app.displayName), listed.omitted);
  assert.equal(isOmittedNonRunning({ isRunning: false, id: "com.apple.DiskImageMounter", path: "/System/Library/CoreServices/DiskImageMounter.app" }), true);
  const driver = await readFile(new URL("../drivers/macos/SkyDriver.swift", import.meta.url), "utf8");
  assert.match(driver, /kMDItemContentType == 'com\.apple\.application-bundle' && kMDItemFSName == '\*\.app' && kMDItemLastUsedDate_Ranking >= \$time\.today\(-30\)/);
  assert.match(driver, /fromMetadataQueryString/);
  assert.equal(driver.includes("applicationDirectories"), false);
  assert.match(driver, /for index in 0\.\.<query\.resultCount/);
  // A window parked in Stage Manager's strip is brought back with AXRaise and AXAddToStage, never AXPress.
  const parked = {
    required: ["stageParkedWindow", "stage parked window without activating", "AXMain", "AXMinimized=false", "CGSOrderWindow", "window on stage", "stage restore failed", "AXAddToStage", "AXWindowsIDs", "activateIgnoringOtherApps"],
    absent: ["CGSHWCaptureWindowList", "captureResolution=best", "nominalResolution"],
  };
  for (const snippet of parked.required) assert.equal(driver.includes(snippet), true, snippet);
  for (const snippet of parked.absent) assert.equal(driver.includes(snippet), false, snippet);
  const stageFn = driver.slice(driver.indexOf("func stageParkedWindow"), driver.indexOf("func stagePointSize"));
  assert.equal(stageFn.includes(".activate("), false);

  const backend = createMemoryBackend();
  const clicked = new Sky(backend, { sleep: async () => {}, now: () => 0 });
  const opened = await clicked.get_app_state({ app: "Notes", capture: false });
  void opened.text;
  const textIndex = opened.text.split("\n").map((line) => /^\t*(\d+) text/.exec(line)).find(Boolean);
  await clicked.click({ app: "Notes", element_index: Number(textIndex[1]) });
  const selected = await clicked.select_text({ app: "Notes", element_index: Number(textIndex[1]), text: "beta" });
  assert.deepEqual(Object.keys(selected), ["caret", "end", "start"]);
  backend.configure("Notes", { minimized: true, frontmost: true, focusedIndex: null });
  const afterClick = await clicked.get_app_state({ app: "Notes", capture: false });
  assert.match(afterClick.text, /There has been no change/);
  assert.equal(afterClick.text.includes("The focused UI element is"), false);
  assert.equal(backend.snapshot("Notes").minimized, false);
  const afterRestore = await clicked.get_app_state({ app: "Notes", capture: false });
  assert.match(afterRestore.text, /The focused UI element is/);


  const repl = {
    redacted: 'nodeRepl.write(""); await new Promise((id0) => setTimeout(id0, 8000)); nodeRepl.write("");',
    methodLengths: { getAXState: 1, click: 2, scroll: 3 },
    consoleText: "abc",
    timeoutText: "js execution timed out after 0.2 s. The script stopped and its JavaScript names were cleared. Check the current state before repeating any action.",
  };
  assert.equal(
    redactSource('nodeRepl.write("hello"); await new Promise((resolve) => setTimeout(resolve, 8000)); nodeRepl.write("x");'),
    repl.redacted,
  );

  const sky = new Sky(createMemoryBackend(), { sleep: async () => {}, now: () => 0 });
  const relaunched = await sky.lookupApp("com.apple.calculator");
  assert.equal(relaunched.id, "com.apple.calculator");
  assert.equal(relaunched.isRunning, false);
  assert.equal(await sky.lookupApp("Not A Real App"), null);
  const quitting = new Sky({
    platform: "linux",
    async listApps() {
      return [{
        id: "com.apple.calculator",
        displayName: "Calculator",
        path: "/System/Applications/Calculator.app",
        isRunning: false,
        useCount: 4,
        lastUsedDate: "2026-10-01T00:00:00Z",
      }];
    },
    async appTerminated() { return true; },
  }, { sleep: async () => {}, now: () => 0 });
  quitting.resolvedApp = {
    id: "com.apple.calculator",
    displayName: "Calculator",
    path: "/System/Applications/Calculator.app",
    pid: 42,
    isRunning: true,
  };
  const afterQuit = await quitting.lookupApp("Calculator", { allowCache: true });
  assert.equal(afterQuit.isRunning, false);
  assert.equal(afterQuit.id, "com.apple.calculator");
  assert.equal(quitting.resolvedApp.pid, undefined);
  const named = await quitting.lookupApp("Calculator");
  assert.equal(named.isRunning, false);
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
    meta: { callId: "c" },
  });
  const badArgs = await session.eval("const app = await cua.getApp('Notes'); await app.click('no')");
  await session.close();
  assert.equal(badArgs.errorKind, "type_error");
  assert.equal(lengths.text, `${repl.methodLengths.getAXState},${repl.methodLengths.click},${repl.methodLengths.scroll}`);
  assert.equal(meta.text, "callId");
  const byId = (id) => messages.find((message) => message.id === id);
  const texts = (id) => (byId(id)?.result?.content ?? []).filter((item) => item.type === "text").map((item) => item.text);
  assert.equal(texts(1).filter((text) => text === repl.consoleText).length, 1);
  assert.equal(texts(1).includes("a") && texts(1).includes("b"), false);
  assert.equal(texts(2).includes(repl.timeoutText), true);
  assert.equal(byId(2).result.isError, true);
  const input2 = new PassThrough();
  const output2 = new PassThrough();
  const messages2 = [];
  const parser2 = createFrameParser((message) => messages2.push(message));
  output2.on("data", (chunk) => parser2(chunk));
  const attached2 = await attachMcp({
    input: input2,
    output: output2,
    sky: new Sky(createMemoryBackend(), { sleep: async () => {}, now: () => 0 }),
    elicit: async () => true,
  });
  input2.write(encodeMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "js", arguments: { code: "await cua.getApp('Notes'); await cua.getState(); nodeRepl.write('ok')" } },
  }));
  const surfaceDeadline = Date.now() + 8000;
  while (!messages2.some((message) => message.id === 1) && Date.now() < surfaceDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const first = messages2.find((message) => message.id === 1).result;
  assert.equal(first.isError, false);
  assert.equal(first._meta, undefined);
  input2.write(encodeMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "js", arguments: { code: "await cua.getState(); const app = await cua.getApp('Notes'); nodeRepl.write(app ? 'app' : '')" } },
  }));
  input2.write(encodeMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "js", arguments: { code: "throw new Error('boom')" } },
  }));
  input2.write(encodeMessage({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "js", arguments: { code: "await (" } },
  }));
  input2.write(encodeMessage({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "js", arguments: { code: "noSuchName()" } },
  }));
  const surfaceDeadline2 = Date.now() + 8000;
  while (!messages2.some((message) => message.id === 7) && Date.now() < surfaceDeadline2) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const earlierBrowser = messages2.find((message) => message.id === 3).result;
  assert.equal(earlierBrowser.isError, false);
  assert.equal(earlierBrowser._meta, undefined);
  for (const id of [4, 6, 7]) {
    const result = messages2.find((message) => message.id === id).result;
    assert.equal(result.isError, true);
    assert.equal(result._meta, undefined, String(id));
  }
  input2.write(encodeMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "js", arguments: { code: "const app = await cua.getApp('Notes'); await app.click('no')" } },
  }));
  const badDeadline = Date.now() + 8000;
  while (!messages2.some((message) => message.id === 2) && Date.now() < badDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const failed = messages2.find((message) => message.id === 2).result;
  assert.equal(failed.isError, true);
  assert.equal(failed._meta, undefined);
  attached2.close();
});

test("auto-emitted text in one cell is a single content item", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const parser = createFrameParser((message) => messages.push(message));
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({
    input,
    output,
    sky: new Sky(createMemoryBackend(), { sleep: async () => {}, now: () => 0 }),
    elicit: async () => true,
  });
  input.write(encodeMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "js", arguments: { code: "const app = await cua.getApp('Notes'); await app.getAXState(); nodeRepl.write('AFTER')" } },
  }));
  const deadline = Date.now() + 8000;
  while (!messages.some((message) => message.id === 1) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  attached.close();
  const texts = messages.find((message) => message.id === 1).result.content.filter((item) => item.type === "text");
  const emitted = texts.filter((item) => item.text.includes("Window:"));
  const written = texts.filter((item) => item.text.includes("AFTER"));
  assert.equal(emitted.length, 1);
  assert.match(emitted[0].text, /There has been no change/);
  assert.equal(emitted[0].text.includes("\nThere has been"), false);
  assert.equal(written.length, 1);
  assert.equal(written[0].text.includes("Window:"), false);
});

test("a write that runs before the tree is still the second content item", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const parser = createFrameParser((message) => messages.push(message));
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({
    input,
    output,
    sky: new Sky(createMemoryBackend(), { sleep: async () => {}, now: () => 0 }),
    elicit: async () => true,
  });
  input.write(encodeMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "js", arguments: { code: "nodeRepl.write('FIRST'); const app = await cua.getApp('Notes'); await app.getAXState()" } },
  }));
  const deadline = Date.now() + 8000;
  while (!messages.some((message) => message.id === 1) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  attached.close();
  const texts = messages.find((message) => message.id === 1).result.content.filter((item) => item.type === "text");
  const treeAt = texts.findIndex((item) => item.text.includes("Window:"));
  const writeAt = texts.findIndex((item) => item.text === "FIRST");
  assert.ok(treeAt >= 0, JSON.stringify(texts));
  assert.ok(writeAt > treeAt, JSON.stringify(texts));
});

test("an unchanged tree keeps the focus line on the returned state", async () => {
  const sky = new Sky(createMemoryBackend(), { sleep: async () => {}, now: () => 0 });
  const dispatch = createDispatch(sky, { elicit: async () => true });
  const first = await dispatch.dispatch("app", { appId: "Notes", method: "getAXState", payload: {} });
  const second = await dispatch.dispatch("app", { appId: "Notes", method: "getAXState", payload: { emit: false } });
  assert.match(first.emits[0].text, /The focused UI element is/);
  assert.match(String(first.value), /The focused UI element is/);
  assert.match(String(second.value), /There has been no change/);
  assert.match(String(second.value), /The focused UI element is/);
  const shot = await dispatch.dispatch("app", { appId: "Notes", method: "getAXStateAndScreenshot", payload: { emit: false } });
  assert.match(shot.value.state, /There has been no change/);
  assert.match(shot.value.state, /The focused UI element is/);
});
