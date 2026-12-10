import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { isOmittedNonRunning, orderListedApps } from "../src/listed-apps.mjs";
import { redactSource, createReplSession } from "../src/repl/session.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { createDispatch } from "../src/cua.mjs";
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

function driverSourceHasMenuCap(source) {
  return source.includes("menuCap") || source.includes("nodes.count < 64");
}

function renderFixture(fixture) {
  const snapshot = assignStableIds({
    appName: fixture.appName,
    windowTitle: fixture.windowTitle,
    window: fixture.window,
    focusedIndex: fixture.focusedDriverIndex ?? fixture.focusedIndex,
    nodes: fixture.nodes,
  }, null);
  return formatTree(snapshot, { omitFocus: fixture.omitFocus === true });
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
  const reference = await readFile(new URL(calculator.referenceFile, fixtureDir));
  assert.equal(Buffer.compare(Buffer.from(calculatorText), reference), 0);
  assert.equal(calculatorText.includes("The focused UI element"), false);

  const texteditOrder = loaded.find((item) => item.id === "textedit-order");
  const orderedText = renderFixture(texteditOrder);
  const beforeAt = texteditOrder.beforeChrome.map((label) => orderedText.indexOf(label));
  const chromeAt = texteditOrder.chrome.map((label) => orderedText.indexOf(label));
  const afterAt = texteditOrder.afterChrome.map((label) => orderedText.indexOf(label));
  assert.equal(beforeAt.every((index) => index >= 0), true, orderedText);
  assert.equal(chromeAt.every((index) => index >= 0), true, orderedText);
  assert.equal(afterAt.every((index) => index >= 0), true, orderedText);
  assert.deepEqual(chromeAt, [...chromeAt].sort((a, b) => a - b));
  assert.ok(Math.max(...beforeAt) < Math.min(...chromeAt));
  assert.ok(Math.max(...chromeAt) < Math.min(...afterAt));
  assert.equal(orderedText.includes(texteditOrder.focus), true);
  assert.equal(orderedText.includes(texteditOrder.window), true, orderedText);
  assert.equal(orderedText.includes(texteditOrder.value), true, orderedText);
  assert.equal(orderedText.includes("\\n"), false, orderedText);

  const dirty = loaded.find((item) => item.id === "textedit-dirty");
  const dirtyText = renderFixture(dirty);
  for (const snippet of dirty.contains) assert.equal(dirtyText.includes(snippet), true, dirtyText);
  for (const snippet of dirty.absent) assert.equal(dirtyText.includes(snippet), false, snippet);
  const dirtyChild = dirtyText.split("\n").find((line) => line.startsWith("\t"));
  assert.equal(dirtyChild.includes(dirty.firstChild), true, dirtyText);

  const scrollbar = loaded.find((item) => item.id === "scrollbar-parts");
  const scrollbarText = renderFixture(scrollbar);
  for (const snippet of scrollbar.contains) assert.equal(scrollbarText.includes(snippet), true, scrollbarText);
  for (const snippet of scrollbar.absent) assert.equal(scrollbarText.includes(snippet), false, scrollbarText);

  const preview = loaded.find((item) => item.id === "preview-tree");
  const previewText = renderFixture(preview);
  const previewWindow = previewText.split("\n").find((line) => line.startsWith("0 "));
  const previewAt = preview.windowOrder.map((label) => previewWindow.indexOf(label));
  assert.equal(previewAt.every((index) => index >= 0), true, previewWindow);
  assert.deepEqual(previewAt, [...previewAt].sort((a, b) => a - b));
  for (const snippet of preview.absent) assert.equal(previewText.includes(snippet), false, previewText);
  assert.equal((previewText.match(/scroll area/g) ?? []).length, 1, previewText);
  for (const snippet of preview.contains) assert.equal(previewText.includes(snippet), true, previewText);
  const highlightAt = previewText.split("\n").find((line) => line.includes("Highlight Selection"));
  const radioAt = previewText.split("\n").find((line) => line.includes("radio button"));
  assert.equal(highlightAt.startsWith("\t\t"), true, highlightAt);
  assert.equal(highlightAt.startsWith("\t\t\t"), false, highlightAt);
  assert.equal(radioAt.startsWith("\t\t\t"), true, radioAt);
  assert.equal(radioAt.startsWith("\t\t\t\t"), false, radioAt);

  const popups = loaded.find((item) => item.id === "popup-description");
  const popupText = renderFixture(popups);
  for (const snippet of popups.contains) assert.equal(popupText.includes(snippet), true, popupText);
  for (const snippet of popups.absent) assert.equal(popupText.includes(snippet), false, popupText);

  const bold = loaded.find((item) => item.id === "textedit-bold");
  const boldText = renderFixture(bold);
  for (const snippet of bold.contains) assert.equal(boldText.includes(snippet), true, boldText);
  for (const snippet of bold.absent) assert.equal(boldText.includes(snippet), false, snippet);

  const hiddenNodes = [
    { index: 0, role: "AXWindow", name: "te.rtf", url: "file:///tmp/te.rtf", parentIndex: null, depth: 0, actions: [], states: [] },
    { index: 1, role: "AXTextArea", name: "", identifier: "First Text View", value: "OPENSKY PARITY SCRATCH\nline two", parentIndex: 0, depth: 1, actions: [], states: ["settable"] },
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
  assert.match(hiddenDiff.text, /The focused UI element is \d+ text entry area \(settable\) ID: First Text View, Value: OPENSKY PARITY SCRATCH\nline two/);

  const stickies = loaded.find((item) => item.id === "stickies-tree");
  const stickiesText = renderFixture(stickies);
  assert.equal(stickiesText.includes(stickies.window), true, stickiesText);
  const scrollAt = stickiesText.indexOf("scroll area");
  for (const label of stickies.beforeScroll) assert.ok(stickiesText.indexOf(label) < scrollAt, label);
  assert.equal(stickiesText.includes(stickies.rich), true, stickiesText);
  for (const snippet of stickies.absent) assert.equal(stickiesText.includes(snippet), false, snippet);
  assert.match(stickiesText, /The focused UI element is \d+ text entry area/);

  const chess = loaded.find((item) => item.id === "chess-menu");
  const chessText = renderFixture(chess);
  const menuAt = chess.menu.map((label) => chessText.search(new RegExp(`^\\t\\d+ ${label}$`, "m")));
  assert.equal(menuAt.every((index) => index >= 0), true, chessText);
  assert.deepEqual(menuAt, [...menuAt].sort((a, b) => a - b));
  assert.ok(chessText.indexOf("minimize button") < chessText.indexOf("document actions"));
  assert.equal(chessText.includes(chess.focus), true);
  assert.equal(driverSourceHasMenuCap(await readFile(new URL("../drivers/macos/SkyDriver.swift", import.meta.url), "utf8")), false);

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
  const visible = orderListedApps(listed.apps.filter((app) => !isOmittedNonRunning(app)));
  assert.deepEqual(visible.map((app) => app.displayName), listed.kept);
  assert.deepEqual(listed.apps.filter((app) => isOmittedNonRunning(app)).map((app) => app.displayName), listed.omitted);
  assert.equal(isOmittedNonRunning({ isRunning: false, id: "com.apple.DiskImageMounter", path: "/System/Library/CoreServices/DiskImageMounter.app" }), true);
  const driver = await readFile(new URL("../drivers/macos/SkyDriver.swift", import.meta.url), "utf8");
  assert.match(driver, /kMDItemContentType == 'com\.apple\.application-bundle' && kMDItemFSName == '\*\.app' && kMDItemLastUsedDate_Ranking >= \$time\.today\(-30\)/);
  assert.match(driver, /fromMetadataQueryString/);
  assert.equal(driver.includes("applicationDirectories"), false);
  assert.match(driver, /for index in 0\.\.<query\.resultCount/);
  const parked = loaded.find((item) => item.id === "parked-capture");
  for (const snippet of parked.required) assert.equal(driver.includes(snippet), true, snippet);
  for (const snippet of parked.absent) assert.equal(driver.includes(snippet), false, snippet);
  const stageFn = driver.slice(driver.indexOf("func stageParkedWindow"), driver.indexOf("func stagePointSize"));
  assert.equal(stageFn.includes(".activate("), false);

  const gap = loaded.find((item) => item.id === "index-gap");
  const gapText = renderFixture(gap);
  assert.equal(gapText, gap.output);
  const gapNumbers = [...gapText.matchAll(/^\t*(\d+) /gm)].map((match) => Number(match[1]));
  assert.deepEqual(gapNumbers, gapNumbers.map((_, index) => index));
  assert.match(gapText, /minimize button/);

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

  const imports = loaded.find((item) => item.id === "imports");

  const repl = loaded.find((item) => item.id === "repl");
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
    meta: { "codex/sandbox-state-meta": { leaked: true }, callId: "c" },
  });
  const skyMod = await session.eval("const mod = await import('@oai/sky'); nodeRepl.write(Object.keys(mod).sort().join(','))");
  const cuaMod = await session.eval("const cuaNs = await import('@oai/cua'); nodeRepl.write(Object.keys(cuaNs).sort().join(','))");
  const badArgs = await session.eval("const app = await cua.getApp('Notes'); await app.click('no')");
  await session.close();
  assert.equal(skyMod.text, imports.sky.join(","));
  assert.equal(cuaMod.text, imports.cua.join(","));
  assert.equal(badArgs.errorKind, "type_error");
  assert.equal(lengths.text, `${repl.methodLengths.getAXState},${repl.methodLengths.click},${repl.methodLengths.scroll}`);
  assert.equal(meta.text.split(",").includes(repl.hiddenMeta), false);
  const byId = (id) => messages.find((message) => message.id === id);
  const texts = (id) => (byId(id)?.result?.content ?? []).filter((item) => item.type === "text").map((item) => item.text);
  assert.equal(texts(1).filter((text) => text === repl.consoleText).length, 1);
  assert.equal(texts(1).includes("a") && texts(1).includes("b"), false);
  assert.equal(texts(2).includes(repl.timeoutText), true);
  assert.equal(byId(2).result.isError, true);
  assert.equal(byId(5).result._meta["codex/toolSurface"].app, null);
  assert.deepEqual(Object.keys(byId(5).result._meta["codex/toolSurface"]), repl.toolSurfaceKeys);
  assert.equal(byId(2).result._meta["codex/toolSurface"], undefined);
  assert.deepEqual(Object.keys(byId(5).result._meta), Object.keys(byId(5).result._meta).sort());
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
  const surfaces = loaded.find((item) => item.id === "surfaces");
  const first = messages2.find((message) => message.id === 1).result;
  assert.equal(first._meta["codex/toolSurface"].kind, "browserUse");
  assert.equal(first._meta["codex/browserUse"], true);
  assert.deepEqual(first._meta.browser_use, {});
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
  assert.equal(earlierBrowser._meta["codex/toolSurface"].kind, "computerUse");
  assert.equal(earlierBrowser._meta["codex/toolSurface"].app.appId, surfaces.appId);
  assert.equal(earlierBrowser._meta["codex/browserUse"], true);
  assert.deepEqual(earlierBrowser._meta.browser_use, {});
  for (const id of [4, 6, 7]) {
    const result = messages2.find((message) => message.id === id).result;
    assert.equal(result.isError, true);
    assert.equal(result._meta["codex/toolSurface"], undefined, String(id));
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
  assert.equal(failed._meta["codex/telemetry"].error_code, "type_error");
  assert.equal(failed._meta["codex/toolSurface"].kind, "computerUse");
  assert.equal(failed._meta["codex/toolSurface"].app.appId, surfaces.appId);
  assert.equal(failed._meta.browser_use, undefined);
  assert.deepEqual(Object.keys(failed._meta), Object.keys(failed._meta).sort());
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
