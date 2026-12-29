import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { SkyError } from "../src/errors.mjs";
import { normalizeKeySpec, splitCombo, toMacCombo, toXdotoolCombo } from "../src/keys.mjs";
import { producedCharacter } from "../src/layout-keys.mjs";
import { Sky } from "../src/sky.mjs";
import { assignStableIds, cleanActionName, createIdTable, diffTrees, formatTree } from "../src/tree.mjs";

test("uppercase letters and punctuation keys", () => {
  assert.equal(normalizeKeySpec("A"), "shift+a");
  assert.equal(toXdotoolCombo("C"), "c");
  assert.equal(toXdotoolCombo("Shift+B"), "shift+b");
  assert.equal(toXdotoolCombo("control+option+PageDown"), "ctrl+alt+Page_Down");
  assert.equal(toXdotoolCombo("esc"), "Escape");
  assert.deepEqual(splitCombo("!"), ["shift", "1"]);
  assert.equal(toMacCombo("!").flags.includes("maskShift"), false);
  assert.equal(toMacCombo("!").keys[0].name, "!");
  assert.equal(toMacCombo("!").keys[0].code, undefined);
  assert.equal(toMacCombo("?").keys[0].name, "?");
  assert.equal(toMacCombo("?").flags.includes("maskShift"), false);
  assert.equal(toMacCombo("A").flags.includes("maskShift"), true);
  assert.equal(toMacCombo("A").keys[0].name, "a");
  assert.equal(toMacCombo("shift+7").keys[0].code, 26);
  assert.equal(toMacCombo("shift+0").keys[0].code, 29);
  assert.equal(toMacCombo("plus").keys[0].code, 69);
  assert.equal(toMacCombo("minus").keys[0].code, 27);
  assert.equal(toMacCombo("+").keys[0].code, 69);
  assert.equal(toMacCombo("-").keys[0].code, 27);
  assert.equal(toMacCombo("shift").flags.includes("maskShift"), true);
  assert.equal(toMacCombo("é").keys[0].name, "é");
  assert.equal(toMacCombo("é").keys[0].code, undefined);
  assert.deepEqual(splitCombo("shift+slash"), ["shift", "slash"]);
  assert.equal(toMacCombo("shift+slash").flags.includes("maskShift"), true);
  assert.equal(toMacCombo("shift+slash").keys[0].name, "slash");
  assert.equal(toMacCombo("keypad_enter").keys[0].name, "KP_Enter");
  assert.equal(toMacCombo("keypad_enter").keys[0].code, 76);
  assert.equal(toMacCombo("kp_enter").keys[0].code, 76);
  assert.throws(
    () => toMacCombo("notakey"),
    (error) => error instanceof SkyError && error.code === "key_not_found" && error.message.includes("keyNotFound(\"notakey\")"),
  );
});

test("action names keep only the Name field", () => {
  assert.equal(cleanActionName("Name:Copy\nTarget:0x0\nSelector:(null)"), "Copy");
  assert.equal(cleanActionName("AXPress"), "press");
  assert.equal(cleanActionName("AXShowMenu"), "show menu");
  assert.equal(cleanActionName("AXScrollToVisible"), "scroll to visible");
  assert.equal(cleanActionName("AXZoomWindow"), "zoom the window");
  assert.equal(cleanActionName("AXOpen"), "open");
  assert.equal(cleanActionName("AXDelete"), "delete");
  assert.equal(cleanActionName("press"), "press");
  assert.equal(cleanActionName("scroll to visible"), "scroll to visible");
});

test("empty groups collapse and bounds stay hidden", () => {
  const snapshot = assignStableIds({
    appName: "Finder",
    windowTitle: "Finder",
    focusedIndex: 2,
    selectedText: "",
    nodes: [
      { index: 0, role: "AXWindow", name: "Finder", value: "", parentIndex: null, depth: 0, actions: [], states: [] },
      { index: 1, role: "AXGroup", name: "", value: "", description: "", parentIndex: 0, depth: 1, actions: [], states: [] },
      { index: 2, role: "AXButton", name: "Desktop", value: "", parentIndex: 1, depth: 2, actions: ["AXPress", "AXZoomWindow"], states: [], bounds: { x: 1, y: 2, width: 3, height: 4 } },
    ],
  }, null);
  const text = formatTree(snapshot);
  assert.match(text, /^Window: "Finder", App: Finder\./);
  assert.equal(text.includes("group"), false);
  assert.match(text, /button Desktop/);
  assert.equal(text.includes("Secondary Actions: press"), false);
  assert.match(text, /Secondary Actions: zoom the window/);
  assert.equal(text.includes("bounds="), false);
  assert.match(text, /The focused UI element is 2 button Desktop/);
  const shown = formatTree(snapshot, { showBounds: true });
  assert.match(shown, /bounds=/);
});

test("bounds-only diffs stay quiet and ids stay put", () => {
  const first = assignStableIds({
    appName: "Notes",
    windowTitle: "Notes",
    nodes: [
      { index: 0, role: "window", name: "Notes", value: "", parentIndex: null, depth: 0 },
      { index: 1, role: "text", name: "Body", value: "alpha", parentIndex: 0, depth: 1 },
    ],
  }, null);
  const moved = structuredClone(first);
  moved.nodes[1].bounds = { x: 9, y: 9, width: 10, height: 10 };
  assert.match(diffTrees(first, moved).text, /no change/i);

  const grown = {
    appName: "Notes",
    windowTitle: "Notes",
    nodes: [
      { index: 0, role: "window", name: "Notes", value: "", parentIndex: null, depth: 0 },
      { index: 1, role: "button", name: "New", value: "", parentIndex: 0, depth: 1 },
      { index: 2, role: "text", name: "Body", value: "alpha", parentIndex: 0, depth: 1 },
    ],
  };
  const second = assignStableIds(grown, first);
  assert.equal(second.nodes.find((node) => node.name === "Body").index, 1);
  assert.equal(second.nodes.find((node) => node.name === "New").index, 2);
  assert.equal(second.nodes.find((node) => node.name === "Body").driverIndex, 2);
});

test("window ids stay put when only the title changes", () => {
  const first = assignStableIds({
    appName: "Safari",
    windowTitle: "Start",
    nodes: [
      { index: 0, role: "AXWindow", name: "Start", value: "", parentIndex: null, depth: 0 },
      { index: 1, role: "AXWebArea", name: "content", value: "hello", parentIndex: 0, depth: 1 },
      { index: 2, role: "AXButton", name: "Reload", value: "", parentIndex: 1, depth: 2 },
    ],
  }, null);
  assert.equal(first.nodes[0].index, 0);
  assert.equal(first.nodes[0].key, "window-root#0");
  const renamed = assignStableIds({
    appName: "Safari",
    windowTitle: "Start — Wikipedia",
    nodes: [
      { index: 0, role: "AXWindow", name: "Start — Wikipedia", value: "", parentIndex: null, depth: 0 },
      { index: 1, role: "AXWebArea", name: "content", value: "hello", parentIndex: 0, depth: 1 },
      { index: 2, role: "AXButton", name: "Reload", value: "", parentIndex: 1, depth: 2 },
    ],
  }, first);
  assert.equal(renamed.nodes.find((node) => node.role === "AXWindow").index, 0);
  assert.equal(renamed.nodes.find((node) => node.name === "content").index, 1);
  assert.equal(renamed.nodes.find((node) => node.name === "Reload").index, 2);
});

test("stable ids still address the same element after the walk shifts", async () => {
  let nodes = [
    { role: "window", name: "Notes", value: "", bounds: { x: 0, y: 0, width: 100, height: 100 }, actions: [], states: [], depth: 0, parentIndex: null },
    { role: "text", name: "Body", value: "alpha", bounds: { x: 0, y: 0, width: 80, height: 40 }, actions: [], states: ["editable"], depth: 1, parentIndex: 0, editable: true },
  ];
  let written = null;
  const backend = {
    platform: "linux",
    async ensureApp() {
      return { id: "notes", displayName: "Notes", path: "/Applications/Notes.app", isRunning: true };
    },
    async tree() {
      return {
        app: "notes",
        appName: "Notes",
        windowTitle: "Notes",
        window: { screenX: 0, screenY: 0, width: 100, height: 100 },
        focusedIndex: 1,
        nodes: nodes.map((node, index) => ({ ...node, index })),
      };
    },
    async screenshot() {
      return { width: 100, height: 100, fileWritten: true, path: "/tmp/opensky-test.png" };
    },
    async isLoading() {
      return false;
    },
    async setValue({ elementIndex, value }) {
      written = elementIndex;
      nodes[elementIndex].value = value;
    },
  };
  const sky = new Sky(backend, { sleep: async () => {}, now: () => 0 });
  const first = await sky.get_app_state({ app: "Notes" });
  void first.text;
  nodes = [
    nodes[0],
    { role: "button", name: "New", value: "", bounds: { x: 0, y: 0, width: 10, height: 10 }, actions: [], states: [], depth: 1, parentIndex: 0 },
    { ...nodes[1], parentIndex: 0, depth: 1 },
  ];
  const second = await sky.get_app_state({ app: "Notes" });
  assert.match(second.text, /button New/);
  await sky.set_value({ app: "Notes", element_index: 1, value: "zeta" });
  assert.equal(written, 2);
  assert.equal(nodes[2].value, "zeta");
  assert.equal(nodes[1].value, "");
});

test("element ids stay put when the text was not read", async () => {
  let nodes = [
    { role: "AXWindow", name: "Safari", value: "", bounds: { x: 0, y: 0, width: 100, height: 100 }, actions: [], states: [], depth: 0, parentIndex: null },
    { role: "AXButton", name: "Translation", description: "Translation", value: "", bounds: { x: 0, y: 0, width: 10, height: 10 }, actions: [], states: [], depth: 1, parentIndex: 0 },
    { role: "AXButton", name: "Reload", description: "Reload", value: "", bounds: { x: 0, y: 0, width: 10, height: 10 }, actions: [], states: [], depth: 1, parentIndex: 0 },
  ];
  const backend = {
    platform: "macos",
    async ensureApp() {
      return { id: "com.apple.Safari", displayName: "Safari", path: "/Safari", isRunning: true };
    },
    async tree() {
      return {
        app: "com.apple.Safari",
        appName: "Safari",
        windowTitle: "Safari",
        window: { screenX: 0, screenY: 0, width: 100, height: 100 },
        focusedIndex: 0,
        nodes: nodes.map((node, index) => ({ ...node, index })),
      };
    },
    async screenshot() {
      return { width: 100, height: 100, fileWritten: true, path: "/tmp/opensky-test.jpg" };
    },
    async isLoading() {
      return false;
    },
  };
  const sky = new Sky(backend, { sleep: async () => {}, now: () => 0 });
  await sky.get_app_state({ app: "Safari" });
  const reload = sky.trees.get("com.apple.Safari").nodes.find((node) => node.name === "Reload").index;
  nodes = [nodes[0], nodes[2]];
  const second = await sky.get_app_state({ app: "Safari", disableDiff: true });
  const again = sky.trees.get("com.apple.Safari").nodes.find((node) => node.name === "Reload").index;
  assert.equal(again, reload);
  assert.match(second.text, new RegExp(`^\\t*${reload} button Reload`, "m"));
});

test("a forced capture failure does not grow screenshot.error", async () => {
  const backend = {
    platform: "macos",
    async ensureApp() {
      return { id: "notes", displayName: "Notes", path: "/Notes", isRunning: true };
    },
    async tree() {
      return {
        app: "notes",
        appName: "Notes",
        windowTitle: "Notes",
        window: { screenX: 0, screenY: 0, width: 80, height: 40 },
        focusedIndex: 0,
        nodes: [
          { index: 0, role: "AXWindow", name: "Notes", value: "", bounds: { x: 0, y: 0, width: 80, height: 40 }, actions: [], states: [], depth: 0, parentIndex: null },
        ],
      };
    },
    async screenshot() {
      throw new Error("screenshot should not be called");
    },
    async isLoading() {
      return false;
    },
  };
  const sky = new Sky(backend, {
    sleep: async () => {},
    now: () => 0,
    forceScreenshotError: "CGS_REQUIRE_INIT ",
  });
  const first = await sky.get_app_state({ app: "Notes" });
  const second = await sky.get_app_state({ app: "Notes" });
  assert.equal(first.screenshot.error, "CoreGraphics was not initialized (CGS_REQUIRE_INIT).");
  assert.equal(second.screenshot.error, first.screenshot.error);
  assert.equal(first.screenshot.url, null);
});

test("a changed parent path is a new key", () => {
  const first = assignStableIds({
    appName: "Safari",
    windowTitle: "Safari",
    nodes: [
      { index: 0, role: "AXWindow", name: "Safari", value: "", parentIndex: null, depth: 0 },
      { index: 1, role: "AXButton", name: "Reload", identifier: "reload-button", value: "", parentIndex: 0, depth: 1 },
      { index: 2, role: "AXButton", name: "Share", value: "", parentIndex: 0, depth: 1 },
    ],
  }, null);
  const reload = first.nodes.find((node) => node.identifier === "reload-button").index;
  const second = assignStableIds({
    appName: "Safari",
    windowTitle: "Safari",
    nodes: [
      { index: 0, role: "AXWindow", name: "Safari", value: "", parentIndex: null, depth: 0 },
      { index: 1, role: "AXGroup", name: "", value: "", parentIndex: 0, depth: 1 },
      { index: 2, role: "AXButton", name: "Reload", identifier: "reload-button", value: "", parentIndex: 1, depth: 2 },
      { index: 3, role: "AXButton", name: "Share", value: "", parentIndex: 1, depth: 2 },
    ],
  }, first);
  assert.equal(second.nodes.find((node) => node.role === "AXWindow").index, 0);
  assert.notEqual(second.nodes.find((node) => node.identifier === "reload-button").index, reload);
});

test("toolbar ids stay in the per-app table when a sibling disappears", () => {
  const table = createIdTable();
  const window = { role: "AXWindow", name: "Safari", value: "", parentIndex: null, depth: 0 };
  const toolbar = { role: "AXToolbar", name: "toolbar", value: "", parentIndex: 0, depth: 1 };
  const button = (index, name, parentIndex) => ({
    index,
    role: "AXButton",
    name,
    description: name,
    value: "",
    parentIndex,
    depth: 2,
  });
  const first = assignStableIds({
    appName: "Safari",
    windowTitle: "Safari",
    nodes: [
      { ...window, index: 0 },
      { ...toolbar, index: 1 },
      button(2, "Translation", 1),
      button(3, "Reload", 1),
      button(4, "Share", 1),
      button(5, "New Tab", 1),
      { index: 6, role: "AXButton", name: "", description: "", subrole: "AXZoomButton", value: "", parentIndex: 0, depth: 1 },
    ],
  }, table);
  const id = (snapshot, name) => snapshot.nodes.find((node) => node.name === name).index;
  const zoom = first.nodes.find((node) => node.subrole === "AXZoomButton").index;
  const second = assignStableIds({
    appName: "Safari",
    windowTitle: "Safari",
    nodes: [
      { ...window, index: 0 },
      { ...toolbar, index: 1 },
      button(2, "Reload", 1),
      button(3, "Share", 1),
      button(4, "New Tab", 1),
      { index: 5, role: "AXButton", name: "", description: "", subrole: "AXZoomButton", value: "", parentIndex: 0, depth: 1 },
    ],
  }, table);
  assert.equal(id(second, "Reload"), id(first, "Reload"));
  assert.equal(id(second, "Share"), id(first, "Share"));
  assert.equal(id(second, "New Tab"), id(first, "New Tab"));
  assert.equal(second.nodes.find((node) => node.subrole === "AXZoomButton").index, zoom);
  assert.notEqual(id(second, "Reload"), id(second, "Share"));
});

test("toolbar ids follow the control when a sibling appears or disappears", () => {
  const window = { index: 0, role: "AXWindow", name: "Safari", value: "", parentIndex: null, depth: 0 };
  const toolbar = { index: 1, role: "AXToolbar", name: "Toolbar", value: "", parentIndex: 0, depth: 1 };
  const first = assignStableIds({
    appName: "Safari",
    windowTitle: "Safari",
    nodes: [
      window,
      toolbar,
      { index: 2, role: "AXButton", name: "Translation", description: "Translation", parentIndex: 1, depth: 2 },
      { index: 3, role: "AXButton", name: "Reload", description: "Reload this page", parentIndex: 1, depth: 2 },
      { index: 4, role: "AXButton", name: "", description: "", subrole: "AXZoomButton", parentIndex: 0, depth: 1 },
    ],
  }, null);
  const reload = first.nodes.find((node) => node.name === "Reload").index;
  const zoom = first.nodes.find((node) => node.subrole === "AXZoomButton").index;
  const second = assignStableIds({
    appName: "Safari",
    windowTitle: "Safari",
    nodes: [
      { ...window, index: 0 },
      { ...toolbar, index: 1 },
      { index: 2, role: "AXButton", name: "Reload", description: "Reload this page", parentIndex: 1, depth: 2 },
      { index: 3, role: "AXButton", name: "Sidebar", description: "Sidebar", parentIndex: 1, depth: 2 },
      { index: 4, role: "AXButton", name: "", description: "", subrole: "AXFullScreenButton", parentIndex: 0, depth: 1 },
      { index: 5, role: "AXButton", name: "", description: "", subrole: "AXZoomButton", parentIndex: 0, depth: 1 },
    ],
  }, first);
  assert.equal(second.nodes.find((node) => node.name === "Reload").index, reload);
  assert.equal(second.nodes.find((node) => node.subrole === "AXZoomButton").index, zoom);
  assert.notEqual(second.nodes.find((node) => node.subrole === "AXFullScreenButton").index, zoom);
});

test("the menu bar and lead paragraph survive an infobox link flood", () => {
  const links = Array.from({ length: 80 }, (_, index) => ({
    index: index + 2,
    role: "AXLink",
    name: `Infobox link ${index} ${"reference ".repeat(6)}`.trim(),
    value: "",
    parentIndex: 1,
    depth: 2,
    actions: ["AXPress"],
    states: [],
    bounds: { x: 420, y: 80 + (index % 20) * 16, width: 280, height: 16 },
  }));
  const leadIndex = 82;
  const snapshot = assignStableIds({
    appName: "Safari",
    windowTitle: "Ada Lovelace — Wikipedia",
    window: { screenX: 0, screenY: 0, width: 900, height: 700 },
    nodes: [
      { index: 0, role: "AXWindow", name: "Ada Lovelace — Wikipedia", value: "", parentIndex: null, depth: 0, actions: [], states: [], bounds: { x: 0, y: 0, width: 900, height: 700 } },
      { index: 1, role: "AXTable", name: "Infobox", value: "", parentIndex: 0, depth: 1, actions: [], states: [], bounds: { x: 400, y: 70, width: 360, height: 500 } },
      ...links,
      { index: leadIndex, role: "AXStaticText", name: "Ada Lovelace was a mathematician and writer.", value: "", parentIndex: 0, depth: 1, actions: [], states: [], bounds: { x: 16, y: 140, width: 360, height: 72 } },
      { index: leadIndex + 1, role: "AXMenuBar", name: "Menu bar", value: "", parentIndex: null, depth: 0, actions: [], states: [] },
      { index: leadIndex + 2, role: "AXMenuBarItem", name: "History", value: "", parentIndex: leadIndex + 1, depth: 1, actions: ["AXPress"], states: [] },
      { index: leadIndex + 3, role: "AXMenuBarItem", name: "File", value: "", parentIndex: leadIndex + 1, depth: 1, actions: [], states: [] },
    ],
  }, null);
  const text = formatTree(snapshot, { budget: 3500 });
  assert.match(text, /mathematician/);
  assert.match(text, /menu bar/);
  assert.match(text, /History/);
  const lead = text.indexOf("mathematician");
  const link = text.indexOf("Infobox link 0");
  assert.ok(lead >= 0);
  if (link >= 0) assert.ok(lead < link);
});

test("toolbar and article text come before navigation in a short budget", () => {
  const links = Array.from({ length: 40 }, (_, index) => ({
    index: index + 3,
    role: "AXLink",
    name: `Nav ${index}`,
    value: "",
    parentIndex: 2,
    depth: 2,
    actions: ["AXPress", "AXShowMenu"],
    states: [],
  }));
  const snapshot = assignStableIds({
    appName: "Safari",
    windowTitle: "Ada Lovelace — Wikipedia",
    nodes: [
      { index: 0, role: "AXWindow", name: "Ada Lovelace — Wikipedia", value: "", parentIndex: null, depth: 0, actions: [], states: [] },
      { index: 1, role: "AXToolbar", name: "Toolbar", value: "", parentIndex: 0, depth: 1, actions: [], states: [] },
      { index: 2, role: "AXLandmarkNavigation", name: "Navigation", value: "", parentIndex: 0, depth: 1, actions: [], states: [] },
      ...links,
      { index: 43, role: "AXLandmarkMain", name: "article", value: "", parentIndex: 0, depth: 1, actions: [], states: [] },
      { index: 44, role: "AXHeading", name: "Ada Lovelace", value: "", parentIndex: 43, depth: 2, actions: ["AXPress"], states: [] },
      { index: 45, role: "AXStaticText", name: "Ada Lovelace", value: "", parentIndex: 44, depth: 3, actions: [], states: [] },
      { index: 46, role: "AXStaticText", name: "Ada Lovelace was a mathematician", value: "", parentIndex: 43, depth: 2, actions: ["AXScrollToVisible"], states: [] },
    ],
  }, null);
  const text = formatTree(snapshot, { budget: 700 });
  const toolbar = text.indexOf("Toolbar");
  const article = text.indexOf("mathematician");
  const nav = text.indexOf("Nav 0");
  assert.ok(toolbar >= 0);
  assert.ok(article >= 0);
  assert.ok(article < toolbar);
  assert.equal(text.includes("Secondary Actions: press"), false);
  assert.equal(text.includes("scroll to visible"), false);
  assert.equal((text.match(/text "Ada Lovelace"$/gm) ?? []).length, 0);
  if (nav >= 0) assert.ok(article < nav);
});

test("a background menu bar item is pressed without a window coordinate", async () => {
  const clicks = [];
  const backend = {
    platform: "macos",
    async ensureApp() {
      return { id: "com.apple.Safari", displayName: "Safari", path: "/Safari", pid: 1, isRunning: true };
    },
    async tree() {
      return {
        app: "com.apple.Safari",
        appName: "Safari",
        windowTitle: "Wikipedia",
        window: { screenX: 100, screenY: 80, width: 800, height: 600 },
        focusedIndex: 0,
        selectedText: "",
        nodes: [
          { role: "AXWindow", name: "Wikipedia", value: "", bounds: { x: 0, y: 0, width: 800, height: 600 }, actions: [], states: [], depth: 0, parentIndex: null },
          { role: "AXMenuBarItem", name: "History", value: "", bounds: { x: -234, y: 0, width: 60, height: 22 }, actions: ["press"], states: [], depth: 0, parentIndex: null },
        ],
      };
    },
    async click(event) {
      clicks.push(event);
    },
  };
  const sky = new Sky(backend, { sleep: async () => {}, now: () => 0 });
  await sky.click({ app: "Safari", element_index: 1 });
  assert.equal(clicks[0].accessibilityOnly, true);
  assert.equal(clicks[0].elementIndex, 1);
});

const US_LAYOUT = {
  0: { 0: "a", 2: "A" },
  18: { 0: "1", 2: "!" },
  24: { 0: "=", 2: "+" },
  26: { 0: "7", 2: "&" },
  27: { 0: "-", 2: "_" },
  29: { 0: "0", 2: ")" },
  44: { 0: "/", 2: "?" },
};

const PT_LAYOUT = {
  0: { 0: "a", 2: "A" },
  18: { 0: "1", 2: "!" },
  24: { 0: "+", 2: "*" },
  26: { 0: "7", 2: "/" },
  27: { 0: "-", 2: "_" },
  29: { 0: "0", 2: "=" },
  39: { 0: "'", 2: "?" },
  41: { 0: "ç", 2: "Ç" },
  44: { 0: "-", 2: "_" },
};

test("characters follow the current layout instead of a US shift table", () => {
  const specs = ["=", "equal", "/", "slash", "?", "!", "-", "_", "é", "ç", "shift+7", "shift+0", "shift+slash", "shift+equal"];
  const expected = {
    "=": { us: "=", pt: "=" },
    equal: { us: "=", pt: "=" },
    "/": { us: "/", pt: "/" },
    slash: { us: "/", pt: "/" },
    "?": { us: "?", pt: "?" },
    "!": { us: "!", pt: "!" },
    "-": { us: "-", pt: "-" },
    _: { us: "_", pt: "_" },
    é: { us: "é", pt: "é" },
    ç: { us: "ç", pt: "ç" },
    "shift+7": { us: "&", pt: "/" },
    "shift+0": { us: ")", pt: "=" },
    "shift+slash": { us: "?", pt: "_" },
    "shift+equal": { us: "+", pt: "*" },
  };
  for (const spec of specs) {
    const us = producedCharacter(spec, US_LAYOUT);
    const pt = producedCharacter(spec, PT_LAYOUT);
    assert.equal(us.text, expected[spec].us, `US ${spec}`);
    assert.equal(pt.text, expected[spec].pt, `PT ${spec}`);
  }
  assert.equal(producedCharacter("é", US_LAYOUT).unicode, true);
  assert.equal(producedCharacter("é", PT_LAYOUT).unicode, true);
  assert.equal(producedCharacter("é", US_LAYOUT).code, undefined);
  assert.equal(producedCharacter("ç", US_LAYOUT).unicode, true);
  assert.equal(producedCharacter("ç", PT_LAYOUT).unicode, false);
  assert.equal(producedCharacter("ç", PT_LAYOUT).code, 41);
  assert.equal(producedCharacter("=", US_LAYOUT).code, 24);
  assert.equal(producedCharacter("=", US_LAYOUT).modifier, 0);
  assert.equal(producedCharacter("=", PT_LAYOUT).code, 29);
  assert.equal(producedCharacter("=", PT_LAYOUT).modifier, 2);
  assert.equal(producedCharacter("/", US_LAYOUT).code, 44);
  assert.equal(producedCharacter("/", PT_LAYOUT).code, 26);
  assert.equal(producedCharacter("/", PT_LAYOUT).modifier, 2);
  assert.equal(producedCharacter("?", US_LAYOUT).modifier, 2);
  assert.equal(producedCharacter("?", PT_LAYOUT).code, 39);
  assert.equal(producedCharacter("!", PT_LAYOUT).code, 18);
  assert.equal(producedCharacter("!", PT_LAYOUT).modifier, 2);
  assert.equal(producedCharacter("-", PT_LAYOUT).modifier, 0);
  assert.equal(producedCharacter("_", US_LAYOUT).code, 27);
  assert.equal(producedCharacter("_", US_LAYOUT).modifier, 2);
  assert.equal(producedCharacter("_", PT_LAYOUT).modifier, 2);
  assert.equal(producedCharacter("shift+7", US_LAYOUT).code, 26);
  assert.equal(producedCharacter("shift+7", US_LAYOUT).modifier, 2);
  assert.equal(producedCharacter("shift+7", PT_LAYOUT).code, 26);
  assert.equal(producedCharacter("shift+0", US_LAYOUT).code, 29);
  assert.equal(producedCharacter("shift+0", PT_LAYOUT).code, 29);
  assert.equal(producedCharacter("shift+0", PT_LAYOUT).text, "=");
  assert.equal(producedCharacter("shift+slash", US_LAYOUT).code, 44);
  assert.equal(producedCharacter("shift+slash", US_LAYOUT).modifier, 2);
  assert.equal(producedCharacter("shift+slash", PT_LAYOUT).code, 44);
  assert.equal(producedCharacter("shift+slash", PT_LAYOUT).text, "_");
  assert.notEqual(producedCharacter("shift+slash", PT_LAYOUT).text, "/");
  assert.equal(producedCharacter("shift+equal", PT_LAYOUT).code, 24);
  assert.equal(producedCharacter("shift+equal", PT_LAYOUT).text, "*");
  assert.notEqual(producedCharacter("shift+equal", PT_LAYOUT).text, "=");
  assert.equal(producedCharacter("equal", PT_LAYOUT).text, "=");
  assert.notEqual(producedCharacter("equal", PT_LAYOUT).text, "+");
  assert.notEqual(producedCharacter("slash", PT_LAYOUT).text, "?");
  assert.equal(toMacCombo("question").keys[0].name, "?");
  assert.equal(toMacCombo("exclam").keys[0].name, "!");
  assert.equal(toMacCombo("colon").keys[0].name, ":");
  assert.equal(toMacCombo("at").keys[0].name, "@");
  assert.equal(toMacCombo("question").flags.includes("maskShift"), false);
  assert.equal(splitCombo("question").join("+"), "question");
});

test("a non-CGS capture failure does not grow screenshot.error", async () => {
  const backend = {
    platform: "macos",
    async ensureApp() {
      return { id: "notes", displayName: "Notes", path: "/Notes", isRunning: true };
    },
    async tree() {
      return {
        app: "notes",
        appName: "Notes",
        windowTitle: "Notes",
        window: { screenX: 0, screenY: 0, width: 80, height: 40 },
        focusedIndex: 0,
        nodes: [
          { index: 0, role: "AXWindow", name: "Notes", value: "", bounds: { x: 0, y: 0, width: 80, height: 40 }, actions: [], states: [], depth: 0, parentIndex: null },
        ],
      };
    },
    async screenshot() {
      throw new Error("screenshot should not be called");
    },
    async isLoading() {
      return false;
    },
  };
  const sky = new Sky(backend, {
    sleep: async () => {},
    now: () => 0,
    forceScreenshotError: "capture miss",
  });
  const first = await sky.get_app_state({ app: "Notes" });
  const second = await sky.get_app_state({ app: "Notes" });
  const third = await sky.get_app_state({ app: "Notes" });
  assert.equal(first.screenshot.error, "capture miss");
  assert.equal(first.screenshot.error.length, 12);
  assert.equal(second.screenshot.error, first.screenshot.error);
  assert.equal(third.screenshot.error, first.screenshot.error);
  assert.equal(second.screenshot.error.length, 12);
  assert.equal(third.screenshot.error.length, 12);
});

test("a toolbar identifier ignores a transient title", () => {
  const table = createIdTable();
  const window = { role: "AXWindow", name: "Wikipedia", value: "", parentIndex: null, depth: 0 };
  const toolbar = { role: "AXToolbar", name: "toolbar", value: "", parentIndex: 0, depth: 1 };
  const button = (index, name, identifier) => ({
    index,
    role: "AXButton",
    subrole: "AXToolbarButton",
    name,
    description: `${name} description`,
    identifier,
    value: "",
    parentIndex: 1,
    depth: 2,
  });
  const fillers = Array.from({ length: 20 }, (_, index) => button(index + 2, `Filler ${index}`, `filler-${index}`));
  const nodes = (title) => [
    { ...window, index: 0 },
    { ...toolbar, index: 1 },
    ...fillers,
    button(22, title, "ReloadButton"),
  ];
  const first = assignStableIds({ appName: "Safari", windowTitle: "Wikipedia", nodes: nodes("Reload") }, table);
  const reload = first.nodes.find((node) => node.identifier === "ReloadButton").index;
  const stopping = assignStableIds({ appName: "Safari", windowTitle: "Wikipedia", nodes: nodes("Stop") }, table);
  assert.equal(stopping.nodes.find((node) => node.identifier === "ReloadButton").index, reload);
  assert.equal(stopping.nodes.find((node) => node.identifier === "ReloadButton").name, "Stop");
  const restored = assignStableIds({ appName: "Safari", windowTitle: "Wikipedia", nodes: nodes("Reload") }, table);
  assert.equal(restored.nodes.find((node) => node.identifier === "ReloadButton").index, reload);
  const unnamed = { role: "AXButton", name: "Share", description: "Share", value: "", parentIndex: 1, depth: 2 };
  const named = assignStableIds({
    appName: "Safari",
    windowTitle: "Wikipedia",
    nodes: [
      { ...window, index: 0 },
      { ...toolbar, index: 1 },
      { ...unnamed, index: 2 },
    ],
  }, null);
  const share = named.nodes.find((node) => node.name === "Share").index;
  const renamed = assignStableIds({
    appName: "Safari",
    windowTitle: "Wikipedia",
    nodes: [
      { ...window, index: 0 },
      { ...toolbar, index: 1 },
      { ...unnamed, index: 2, name: "Share This", description: "Share This" },
    ],
  }, named);
  assert.notEqual(renamed.nodes.find((node) => node.name === "Share This").index, share);
});

test("document trees keep containers, descriptions, and menu names", () => {
  const nodes = [
    { index: 0, role: "AXWindow", name: "te.rtf", url: "file:///tmp/te.rtf", parentIndex: null, depth: 0, actions: [], states: [] },
    { index: 1, role: "AXScrollArea", name: "", parentIndex: 0, depth: 1, actions: ["AXScrollLeftByPage"], states: [] },
    { index: 2, role: "AXTextArea", name: "", identifier: "First Text View", value: "hello", parentIndex: 1, depth: 2, states: ["settable"], actions: [] },
    { index: 3, role: "AXScrollBar", name: "", value: "0.5", parentIndex: 1, depth: 2, states: ["disabled"], actions: [] },
    { index: 4, role: "AXRuler", name: "", parentIndex: 1, depth: 2, actions: [], states: [] },
    { index: 5, role: "AXRulerMarker", name: "", value: "1.5", parentIndex: 4, depth: 3, actions: [], states: [] },
    { index: 6, role: "AXGroup", name: "", parentIndex: 0, depth: 1, actions: [], states: [] },
    { index: 7, role: "AXCheckBox", subrole: "AXSegment", name: "bold", description: "bold", help: "Bold text", value: "0", parentIndex: 6, depth: 2, actions: [], states: [] },
    { index: 8, role: "AXColorWell", name: "text color", description: "text color", help: "Click to choose the text color", value: "rgb 0 0 0 1", parentIndex: 0, depth: 1, actions: ["AXShowMenu"], states: [] },
    { index: 9, role: "AXComboBox", name: "font size", description: "font size", value: "20", parentIndex: 0, depth: 1, actions: ["AXConfirm"], states: ["settable"] },
    { index: 10, role: "AXStaticText", name: "te.rtf", parentIndex: 0, depth: 1, actions: [], states: [] },
    { index: 11, role: "AXMenuBar", name: "", parentIndex: null, depth: 0, actions: [], states: [] },
    { index: 12, role: "AXMenuBarItem", name: "Apple", parentIndex: 11, depth: 1, actions: ["AXCancel", "AXPick"], states: [] },
    { index: 13, role: "AXMenuBarItem", name: "File", parentIndex: 11, depth: 1, actions: ["AXCancel", "AXPick"], states: [] },
  ];
  const text = formatTree(assignStableIds({
    appName: "TextEdit",
    windowTitle: "te.rtf",
    focusedIndex: 2,
    nodes,
  }, null));
  assert.match(text, /0 standard window te\.rtf, Secondary Actions: Raise, URL: file:\/\/\/tmp\/te\.rtf/);
  assert.match(text, /scroll area Secondary Actions: Scroll Left, Scroll Right, Scroll Up, Scroll Down/);
  assert.match(text, /scroll bar \(disabled, settable, float\) 0\.5/);
  assert.match(text, /ruler marker \(settable, float\) Value: 1\.5, Secondary Actions: Delete/);
  assert.match(text, /^\t\d+ container$/m);
  assert.match(text, /checkbox Description: bold, Help: Bold text, Value: 0/);
  assert.match(text, /color well Description: text color, Help: Click to choose the text color/);
  assert.match(text, /combo box \(settable\) Description: font size, Value: 20, Secondary Actions: Confirm/);
  assert.equal(text.includes("Apple"), false);
  assert.equal(text.includes("menu bar item"), false);
  assert.equal(text.includes("Selected text:"), false);
  assert.match(text, /^\t\d+ File$/m);
  assert.match(text, /The focused UI element is 2 text entry area \(settable\) Value: hello, ID: First Text View/);
  assert.ok(text.indexOf("scroll area") < text.indexOf("text te.rtf"));
});

test("structural containers collapse and unnamed controls keep their labels", () => {
  const nodes = [
    { index: 0, role: "AXWindow", name: "Calculator", parentIndex: null, depth: 0, actions: [], states: [] },
    { index: 1, role: "AXToolbar", name: "", parentIndex: 0, depth: 1, actions: [], states: [] },
    { index: 2, role: "AXButton", name: "", description: "Show Sidebar", help: "Show or hide the sidebar", parentIndex: 1, depth: 2, actions: [], states: [] },
    { index: 3, role: "AXSplitGroup", name: "main", identifier: "main", description: "SidebarNavigationSplitView", parentIndex: 0, depth: 1, actions: [], states: [] },
    { index: 4, role: "AXHostingView", name: "", identifier: "SidebarHost", parentIndex: 3, depth: 2, actions: [], states: [] },
    { index: 5, role: "AXHostingView", name: "", parentIndex: 4, depth: 3, actions: [], states: [] },
    { index: 6, role: "AXGroup", name: "CalculatorKeypadView", identifier: "CalculatorKeypadView", parentIndex: 5, depth: 4, actions: [], states: [] },
    { index: 7, role: "AXScrollArea", name: "", description: "Edit field", identifier: "StandardInputView", parentIndex: 6, depth: 5, actions: ["AXScrollLeftByPage", "AXCopy"], states: [] },
    { index: 8, role: "AXStaticText", name: "", value: "\u200e0", parentIndex: 7, depth: 6, actions: [], states: [] },
    { index: 9, role: "AXButton", name: "", description: "All Clear", identifier: "AllClear", parentIndex: 6, depth: 5, actions: [], states: [] },
    { index: 10, role: "AXButton", name: "Percent", identifier: "Percent", parentIndex: 6, depth: 5, actions: [], states: [] },
    { index: 15, role: "AXButton", name: "Equals", identifier: "Equals", parentIndex: 6, depth: 5, actions: [], states: [] },
    { index: 16, role: "AXButton", name: "", help: "Negate the display", identifier: "Negate", parentIndex: 6, depth: 5, actions: [], states: [] },
    { index: 17, role: "AXButton", name: "", description: "font size", parentIndex: 0, depth: 1, actions: [], states: [] },
    { index: 11, role: "AXFullScreenButton", name: "", parentIndex: 0, depth: 1, actions: [], states: [] },
    { index: 12, role: "AXGroup", name: "", parentIndex: 11, depth: 2, actions: [], states: [] },
    { index: 13, role: "AXMenuButton", name: "", description: "list style", help: "Choose a list style", parentIndex: 0, depth: 1, actions: [], states: [] },
    { index: 18, role: "AXMenuButton", name: "", description: "document actions", parentIndex: 0, depth: 1, actions: [], states: ["disabled"] },
    { index: 14, role: "AXStaticText", name: "", value: "te.rtf", parentIndex: 0, depth: 1, actions: [], states: [] },
  ];
  const tree = assignStableIds({ appName: "Calculator", windowTitle: "Calculator", nodes }, null);
  assert.equal(tree.nodes.some((node) => String(node.role).includes("Hosting")), false);
  const text = formatTree({ ...tree, focusedIndex: tree.nodes.find((node) => node.role === "AXScrollArea").index });
  assert.match(text, /^\t\d+ toolbar$/m);
  assert.match(text, /button Description: Show Sidebar, Help: Show or hide the sidebar/);
  const equalsAt = text.indexOf("button Equals");
  const toolbarAt = text.search(/^\t\d+ toolbar$/m);
  assert.ok(equalsAt >= 0 && toolbarAt > equalsAt);
  assert.equal(text.includes("hosting view"), false);
  assert.match(text, /split group main, SidebarNavigationSplitView/);
  assert.equal(text.includes("ID: main"), false);
  assert.match(text, /container CalculatorKeypadView/);
  assert.equal(text.includes("ID: CalculatorKeypadView"), false);
  assert.match(text, /scroll area Description: Edit field, ID: StandardInputView, Secondary Actions: Copy/);
  assert.equal(text.includes("Scroll Left"), false);
  assert.match(text, /text \u200e0/);
  assert.equal(/Value: \u200e0/.test(text), false);
  assert.match(text, /button Description: All Clear, ID: AllClear/);
  assert.match(text, /button Percent$/m);
  assert.equal(text.includes("ID: Percent"), false);
  assert.match(text, /button Equals$/m);
  assert.equal(text.includes("ID: Equals"), false);
  assert.match(text, /Help: Negate the display, ID: Negate/);
  assert.equal(/ID: Negate, Help:/.test(text), false);
  assert.match(text, /button font size$/m);
  assert.equal(text.includes("Description: font size"), false);
  assert.match(text, /menu button \(disabled\) document actions/);
  assert.equal(text.includes("Description: document actions"), false);
  assert.match(text, /menu button Description: list style, Help: Choose a list style/);
  assert.match(text, /The focused UI element is \d+ scroll area Description: Edit field/);
  assert.match(text, /text te\.rtf/);
  assert.equal(text.includes("Value: te.rtf"), false);
  const numbers = [...text.matchAll(/^\t*(\d+) /gm)].map((match) => Number(match[1]));
  const unique = [...new Set(numbers)].sort((a, b) => a - b);
  assert.deepEqual(unique, unique.map((_, index) => unique[0] + index));
});

test("a page too long for the list gives up its own lines: the browser's tabs, address field and menus stay", () => {
  const bounds = { x: 0, y: 0, width: 800, height: 600 };
  const nodes = [
    { index: 0, role: "AXWindow", name: "Page", parentIndex: null, depth: 0, bounds },
    { index: 1, role: "AXGroup", name: "contents", parentIndex: 0, depth: 1, bounds },
    { index: 2, role: "AXWebArea", name: "Page", parentIndex: 1, depth: 2, bounds },
    { index: 3, role: "AXGroup", name: "top", parentIndex: 0, depth: 1, bounds },
    { index: 4, role: "AXRadioButton", name: "Page", parentIndex: 3, depth: 2, bounds },
    { index: 5, role: "AXButton", name: "New Tab", parentIndex: 3, depth: 2, bounds },
    { index: 6, role: "AXTextField", name: "Address and search bar", parentIndex: 3, depth: 2, bounds },
    { index: 7, role: "AXMenuBar", name: "", parentIndex: null, depth: 0, bounds },
    { index: 8, role: "AXMenuBarItem", name: "File", parentIndex: 7, depth: 1, bounds },
  ];
  // The driver reads what the page holds last.
  for (let n = 1; n <= 900; n += 1) nodes.push({ index: 8 + n, role: "AXStaticText", value: `line ${n} of a long page`, name: "", parentIndex: 2, depth: 3, bounds });
  const text = formatTree({ appName: "Browser", windowTitle: "Page", window: { width: 800, height: 600 }, nodes });
  assert.ok(text.length <= 15_100, `${text.length} characters`);
  for (const part of ["line 1 of a long page", "New Tab", "Address and search bar", "File", "…"]) assert.ok(text.includes(part), part);
  assert.ok(!text.includes("line 900 of a long page"));
  assert.ok(text.indexOf("…") < text.indexOf("New Tab"), "the cut is marked where the page ends");
  const cut = /(\d+) of (\d+) lines omitted\. app\.getAXState\(\{offset:(\d+)\}\)/.exec(text);
  assert.ok(cut);
  assert.equal(Number(cut[1]), 900 - (text.match(/of a long page/g) ?? []).length);
  assert.equal(Number(cut[2]), text.split("\n").filter((line) => /^\s*\d+ /.test(line)).length + Number(cut[1]));
  const screen = formatTree({ appName: "Browser", windowTitle: "Page", nodes }, { screen: true });
  assert.match(screen, /cua\.screen\.getState\(\{offset:\d+\}\)/);
});

test("what a driver says of an element is told with the number the caller has", async () => {
  const backend = createMemoryBackend();
  const sky = new Sky(backend);
  await sky.get_app_state({ app: "Notes" });
  const { nodes } = backend.snapshot("Notes");
  // Another button comes in before Save: its number stays 2, and the driver counts it as 3.
  backend.configure("Notes", { nodes: [nodes[0], nodes[1], { ...nodes[2], name: "Delete" }, nodes[2]] });
  await sky.get_app_state({ app: "Notes" });
  await assert.rejects(sky.set_value({ app: "Notes", element_index: 2, value: "x" }), { message: "Element 2 is not editable" });
  backend.click = async ({ elementIndex }) => { throw new SkyError("element_not_found", `No element_index ${elementIndex}`); };
  await assert.rejects(sky.click({ app: "Notes", element_index: 2 }), { message: "No element_index 2" });
});
