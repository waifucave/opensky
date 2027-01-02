import { existsSync, readFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renderValue } from "./render-value.mjs";
import vm from "node:vm";
import { parentPort } from "node:worker_threads";
import { secondsOf } from "../keys.mjs";
import { NO_MODULES_MESSAGE, forSystem } from "./text.mjs";
import { HOST_MOSS, confirmationParagraph, guideFor, levelOfMeta, mossConfirmationFor } from "./moss.mjs";

const BUILTINS = new Set(builtinModules);
const EARLY_GLOBALS = ["DisposableStack", "AsyncDisposableStack", "SharedArrayBuffer", "WebAssembly"];
const LATE_GLOBALS = [
  "Buffer", "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "AbortController", "AbortSignal",
  "structuredClone", "fetch", "Headers", "Request", "Response", "performance", "crypto",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask",
  "setImmediate", "clearImmediate", "atob", "btoa",
];

const state = {
  meta: {},
  target: "mac",
  dirs: [],
  chunks: [],
  images: [],
  emits: [],
  output: [],
  rewrite: false,
  host: null,
  modules: true,
};
const modules = new Map();
let known = new Set();
let constNames = new Set();
let prevUrl = null;
let prevModule = null;
let generation = 0;
let hostSeq = 0;
const hostPending = new Map();
const screenCaptions = new WeakMap();
const nativeCache = new Map();

const sandbox = {};
const context = vm.createContext(sandbox, { codeGeneration: { strings: false } });
const latePresent = LATE_GLOBALS.filter((name) => globalThis[name] !== undefined);
const earlyPresent = EARLY_GLOBALS.filter((name) => globalThis[name] !== undefined);
vm.runInContext(`
globalThis.console = globalThis.console;
globalThis.agent = {};
globalThis.cua = {};
`, context);
for (const name of earlyPresent) {
  if (context[name] === undefined) context[name] = globalThis[name];
}
context.global = context;
for (const name of latePresent) context[name] = globalThis[name];
context.nodeRepl = {};
context.tmpDir = "";

const asRealmFunction = vm.runInContext(`(function () {
  function bind(fn) {
    const count = typeof fn.length === "number" ? fn.length : 0;
    if (count <= 0) return function () { return fn.apply(this, arguments); };
    if (count === 1) return function (a) { return fn.apply(this, arguments); };
    if (count === 2) return function (a, b) { return fn.apply(this, arguments); };
    return function (a, b, c) { return fn.apply(this, arguments); };
  }
  return bind;
})()`, context);
const revive = vm.runInContext(`(function () {
  function copyValue(value) {
    if (value == null || typeof value !== "object") return value;
    if (typeof value === "function") return value;
    if (ArrayBuffer.isView(value)) return value;
    const tag = Object.prototype.toString.call(value);
    if (tag === "[object Error]") return value;
    if (Array.isArray(value)) {
      const out = [];
      for (let i = 0; i < value.length; i += 1) out.push(copyValue(value[i]));
      return out;
    }
    const out = {};
    for (const key of Object.keys(value)) out[key] = copyValue(value[key]);
    return out;
  }
  return copyValue;
})()`, context);
const realmObject = vm.runInContext(
  `(spec) => {
    const obj = {};
    for (const key of Object.keys(spec)) obj[key] = spec[key];
    return obj;
  }`,
  context,
);
const bufferFrom = vm.runInContext("(bytes) => Buffer.from(bytes)", context);

function publish(source) {
  const spec = {};
  const wrapped = new Map();
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== "function") {
      spec[key] = value;
      continue;
    }
    if (!wrapped.has(value)) wrapped.set(value, asRealmFunction(value));
    spec[key] = wrapped.get(value);
  }
  return realmObject(spec);
}

function hostError(message) {
  return new Error(message);
}

const MODIFIER_KEYS = new Set(["shift", "ctrl", "control", "alt", "option", "cmd", "command", "meta", "super"]);

function modifierOnly(key) {
  const parts = String(key ?? "").split("+").map((part) => part.trim().toLowerCase()).filter(Boolean);
  return parts.length > 0 && parts.every((part) => MODIFIER_KEYS.has(part));
}

function hostCall(name, args) {
  const id = ++hostSeq;
  return new Promise((resolve, reject) => {
    hostPending.set(id, { resolve, reject });
    parentPort.postMessage({ op: "host", id, name, args });
  });
}

function writeValue(value) {
  const text = typeof value === "string" ? value : renderValue(value);
  state.chunks.push(text);
  state.output.push({ type: "text", text, kind: "write" });
}

function pushEmits(emits) {
  for (const item of emits ?? []) {
    if (item?.type === "image") {
      const image = { type: "image", mimeType: item.mimeType ?? "image/jpeg",
        ...(item.hostPart == null ? { bytes: item.bytes } : { hostPart: item.hostPart }) };
      state.images.push(image);
      state.output.push(image);
    } else if (item?.text != null || item?.hostPart != null) {
      const entry = { type: "text", kind: "emit",
        ...(item.hostPart == null ? { text: String(item.text) } : { hostPart: item.hostPart }) };
      state.emits.push(entry);
      state.output.push(entry);
    }
  }
}

async function callHost(name, args) {
  const result = await hostCall(name, args);
  if (result?.emits) pushEmits(result.emits);
  if (!result || result.value == null) return undefined;
  return revive(result.value);
}

function formatArg(value) {
  return typeof value === "string" ? value : renderValue(value, 4);
}

context.console = {
  log(...args) { writeValue(args.map(formatArg).join(" ")); },
  info(...args) { this.log(...args); },
  debug(...args) { this.log(...args); },
  warn(...args) { this.log(...args); },
  error(...args) { this.log(...args); },
};

function freezeMeta(meta) {
  const source = meta && typeof meta === "object" ? meta : {};
  const out = {};
  for (const key of Object.keys(source).sort()) {
    out[key] = freezeValue(source[key]);
  }
  return Object.freeze(out);
}

function freezeValue(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(freezeValue));
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = freezeValue(value[key]);
    return Object.freeze(out);
  }
  return value;
}

const codexEnv = Object.freeze({ OPENSKY_SURFACES: "browser,computer" });
const mossEnv = Object.freeze({ OPENSKY_SURFACES: "browser,computer" });

function installNodeRepl() {
  context.nodeRepl = Object.freeze({
    cwd: process.cwd(),
    homeDir: homedir(),
    tmpDir: tmpdir(),
    env: state.host === HOST_MOSS ? (state.browserOnly === true ? Object.freeze({ OPENSKY_SURFACES: "browser" }) : mossEnv) : codexEnv,
    requestMeta: freezeMeta(state.meta),
    write(value, _itemId) { writeValue(value); },
    emitImage(image) {
      const caption = screenCaptions.get(image?.bytes);
      if (caption) pushEmits([{ type: "text", text: caption }]);
      const entry = {
        type: "image",
        bytes: image?.bytes ?? new Uint8Array(),
        mimeType: image?.mimeType ?? "image/png",
      };
      state.images.push(entry);
      state.output.push(entry);
    },
    rpc(service, request) {
      return callHost("rpc", { service, request });
    },
  });
  context.tmpDir = context.nodeRepl.tmpDir;
}

function makeApp(info) {
  const appId = info.appId;
  const gate = (action) => callHost("app", { appId, method: "approve", payload: { action } });
  return publish({
    getAXState(opts) {
      return callHost("app", { appId, method: "getAXState", payload: opts ?? {} });
    },
    getScreenshot(opts) {
      return callHost("app", { appId, method: "getScreenshot", payload: opts ?? {} }).then((image) => bufferFrom(image?.bytes ?? []));
    },
    getAXStateAndScreenshot(opts) {
      return callHost("app", { appId, method: "getAXStateAndScreenshot", payload: opts ?? {} }).then((value) => publish({
        state: value?.state,
        screenshot: bufferFrom(value?.screenshot?.bytes ?? []),
      }));
    },
    paste(text, opts) {
      return gate("paste").then(() => {
        if (typeof text !== "string") throw hostError("Pass the text to paste as a string.");
        if (!["text", "md", "html"].includes(opts?.format)) throw hostError('Pass format as "text", "md" or "html".');
        return callHost("app", { appId, method: "paste", payload: { text, format: opts.format } });
      });
    },
    click(target, opts) {
      return gate("click").then(() => callHost("app", { appId, method: "click", payload: clickPayload(target, opts ?? {}) }));
    },
    drag(from, to, opts) {
      return gate("drag").then(() => {
        const start = pair(from, "from");
        const end = pair(to, "to");
        return callHost("app", {
          appId,
          method: "drag",
          payload: { from_x: start.x, from_y: start.y, to_x: end.x, to_y: end.y, ...(opts?.asActive == null ? {} : { as_active: opts.asActive }) },
        });
      });
    },
    pressKey(key, opts) {
      return gate("press_key").then(() => {
        checks.pressKey(key);
        if (modifierOnly(key)) {
          throw hostError(`pressKey needs a key that is not only modifiers: ${JSON.stringify(key)}`);
        }
        return callHost("app", { appId, method: "pressKey", payload: { key, duration: secondsOf((opts ?? {}).durationMs) } });
      });
    },
    scroll(target, direction, pages) {
      return gate("scroll").then(() => {
      const payload = { direction, pages };
      if (typeof target === "number") payload.element_index = target;
      else if (Array.isArray(target)) {
        payload.x = target[0];
        payload.y = target[1];
      }
      return callHost("app", { appId, method: "scroll", payload });
      });
    },
    selectText(elementIndex, text, opts) {
      return gate("select_text").then(() => {
      if (typeof text !== "string" || text.length === 0) throw hostError("Pass non-empty text to selectText after the element number.");
      return callHost("app", {
        appId,
        method: "selectText",
        payload: {
          element_index: elementIndex,
          text,
          prefix: opts?.prefix,
          suffix: opts?.suffix,
          selection_type: opts?.selectionType ?? "text",
        },
      });
      });
    },
    setValue(elementIndex, value) {
      return gate("set_value").then(() => callHost("app", { appId, method: "setValue", payload: { element_index: elementIndex, value } }));
    },
    typeText(text, elementIndex) {
      return gate("type_text").then(() => callHost("app", { appId, method: "typeText", payload: { text, element_index: elementIndex } }));
    },
    performSecondaryAction(elementIndex, action) {
      return gate("perform_secondary_action").then(() => callHost("app", {
        appId,
        method: "performSecondaryAction",
        payload: { element_index: elementIndex, action },
      }));
    },
  });
}

function pair(value, label) {
  if (!Array.isArray(value) || !Number.isFinite(value[0]) || !Number.isFinite(value[1])) {
    throw hostError(`${label} must include finite x and y coordinates`);
  }
  return { x: value[0], y: value[1] };
}

function clickPayload(target, opts) {
  const payload = {
    mouse_button: opts.mouseButton ?? "left",
    click_count: opts.clickCount ?? 1,
  };
  if (opts.key) payload.key = opts.key;
  if (opts.durationMs != null) payload.duration = secondsOf(opts.durationMs);
  if (opts.asActive != null) payload.as_active = opts.asActive;
  if (typeof target === "number" && Number.isInteger(target)) payload.element_index = target;
  else if (typeof target === "string") throw hostError("elementIndex must be an integer");
  else if (Array.isArray(target) && Number.isFinite(target[0]) && Number.isFinite(target[1])) {
    payload.x = target[0];
    payload.y = target[1];
  } else throw hostError("coordinate must include finite x and y coordinates");
  return payload;
}

function makeComputer() {
  const computer = { target: state.target };
  for (const method of [
    "list_apps", "click", "drag", "paste", "perform_secondary_action", "press_key",
    "scroll", "select_text", "set_value", "type_text",
  ]) {
    computer[method] = async (payload) => callHost("computer", { method, payload: payload ?? {} });
  }
  computer.get_app_state = async (payload) => {
    checks.computerState(payload);
    const result = await hostCall("computer", { method: "get_app_state", payload });
    if (result?.emits) pushEmits(result.emits);
    if (!result || result.value == null) return undefined;
    // The host object stays plain. Copying it into this realm would hide proto0,
    // and a custom inspect symbol is printed instead of the prototype line.
    return result.value;
  };
  return publish(computer);
}

// Foreground mode: the person's own mouse and keyboard, in what is on the screen. No app is attached.
function makeScreen() {
  const calls = screenCalls({});
  return publish({
    getState(opts) { return callHost("screen", { method: "getState", payload: opts ?? {} }); },
    ...calls,
    // The same on one window of an app: its pictures and points are that window's.
    async attach(app, opts) {
      const info = await callHost("screen", { method: "attach", payload: { app, window: opts?.window } });
      return publish({
        app: info.app,
        title: info.title,
        ...screenCalls({ attached: info.id }),
        detach() { return callHost("screen", { method: "detach", payload: { attached: info.id } }); },
      });
    },
  });
}

function screenCalls(where) {
  const act = (method, payload) => callHost("screen", { method, payload: { ...payload, ...where } });
  return {
    getScreenshot(opts) {
      return act("getScreenshot", opts ?? {}).then((image) => {
        const bytes = bufferFrom(image?.bytes ?? []);
        if (image?.caption) {
          screenCaptions.set(bytes, image.caption);
          Object.defineProperty(bytes, "view", { value: image.view });
        }
        return bytes;
      });
    },
    click(target, opts) { return act("click", { ...(opts ?? {}), target }); },
    move(target) { return act("move", { target }); },
    drag(from, to) { return act("drag", { from, to }); },
    scroll(target, direction, pages) { return act("scroll", { target, direction, pages }); },
    typeText(text) { return act("typeText", { text }); },
    paste(text, opts) { return act("paste", { text, format: opts?.format }); },
    async pressKey(key, opts) {
      checks.pressKey(key);
      if (modifierOnly(key)) throw hostError(`pressKey needs a key that is not only modifiers: ${JSON.stringify(key)}`);
      return act("pressKey", { key, durationMs: opts?.durationMs });
    },
  };
}

function makeBrowser(row) {
  const browserId = row?.id ?? "extension";
  return publish({
    id: browserId,
    name: row?.name,
    type: row?.type,
    tabs: publish({
      async new(url) {
        const info = await callHost("createBrowserTab", { browserId, url });
        return makeTab(info);
      },
      async list() {
        const all = await callHost("listTabs", {});
        return (all ?? []).filter((tab) => !tab.browserId || tab.browserId === browserId);
      },
    }),
  });
}

function makeBrowsers() {
  // The host arrives with the init message, after this object is made, so read it at call time.
  const moss = () => state.host === HOST_MOSS;
  return publish({
    list() { return callHost("listBrowsers", {}); },
    async get(id) {
      const row = await callHost("getBrowser", { id: moss() && (id == null || id === "") ? "builtin" : id });
      return moss() ? makeBrowser(row) : row;
    },
    async getDefault() {
      const row = await callHost("getBrowser", { id: moss() ? "builtin" : "1" });
      return moss() ? makeBrowser(row) : row;
    },
    async getForUrl(_url) {
      const row = await callHost("getBrowser", { id: moss() ? "builtin" : "1" });
      return moss() ? makeBrowser(row) : row;
    },
  });
}

function makeDocumentation() {
  return publish({
    get(name) {
      const level = levelOfMeta(state.meta);
      if (name == null || name === "api") return forSystem(guideFor(state.host, { level, browserOnly: state.browserOnly === true, modules: state.modules, extension: state.extension, access: state.access }), state.words);
      if (name === "confirmation" || name === "confirmation-policy") return state.host === HOST_MOSS ? mossConfirmationFor(level) : confirmationParagraph();
      throw new Error(`No document named ${name}`);
    },
  });
}

function makeCua() {
  async function getState(_opts) {
    return callHost("getState", {});
  }
  return publish({
    getState,
    initialize: getState,
    async getApp(target) {
      checks.getApp(target);
      const info = await callHost("getApp", { target });
      return makeApp(info ?? { appId: target });
    },
    async listApps(_opts) { return callHost("listApps", {}); },
    // A question of the system: what is open, or with its name a wish for its answer. It presses nothing.
    async systemQuestion(ref, opts) { return callHost("question", { ref, wants: opts?.wants, why: opts?.why }); },
    async getBrowser(opts) {
      const id = typeof opts === "string" ? opts : opts?.id;
      const row = await callHost("getBrowser", { id: state.host === HOST_MOSS && (id == null || id === "") ? "builtin" : id });
      return state.host === HOST_MOSS ? makeBrowser(row) : row;
    },
    async createBrowserTab(browserId, url, _opts) {
      const info = await callHost("createBrowserTab", { browserId, url });
      return makeTab(info);
    },
    async getTab(ref, _opts) {
      if (state.host !== HOST_MOSS) checks.getTab(ref);
      const info = await callHost("getTab", { ref });
      return makeTab(info);
    },
    async listBrowsers(_opts) { return callHost("listBrowsers", {}); },
    async listTabs(_opts) { return callHost("listTabs", {}); },
    rewriteDocumentation() { state.rewrite = true; },
    browsers: null,
    computer: null,
    screen: null,
  });
}

function tabClickTarget(target, opts) {
  if (typeof target === "number") return { element_index: target, ...(opts ?? {}) };
  if (Array.isArray(target)) return { x: target[0], y: target[1], ...(opts ?? {}) };
  return { ...(target ?? {}), ...(opts ?? {}) };
}

function makeTab(info) {
  const tabId = info?.id;
  return publish({
    id: tabId,
    async paste(elementIndex, text, opts = {}) {
      await callHost("tab", { tabId, method: "paste", payload: { elementIndex, text, format: opts.format } });
    },
    async pressKey(elementIndex, key, opts = {}) {
      checks.pressKey(key);
      await callHost("tab", { tabId, method: "pressKey", payload: { elementIndex, key, durationMs: opts.durationMs } });
    },
    async typeText(elementIndex, text) {
      await callHost("tab", { tabId, method: "typeText", payload: { elementIndex, text } });
    },
    async goto(url) { return callHost("tab", { tabId, method: "goto", payload: { url } }); },
    async back() { await callHost("tab", { tabId, method: "back", payload: {} }); },
    async forward() { await callHost("tab", { tabId, method: "forward", payload: {} }); },
    async reload() { await callHost("tab", { tabId, method: "reload", payload: {} }); },
    async close() { await callHost("tab", { tabId, method: "close", payload: {} }); },
    async click(target, opts) {
      await callHost("tab", { tabId, method: "click", payload: { target: tabClickTarget(target, opts) } });
    },
    async select(target, option) {
      await callHost("tab", { tabId, method: "select", payload: { target: tabClickTarget(target), value: option } });
    },
    async type(text, opts) {
      await callHost("tab", { tabId, method: "type", payload: { text, selector: opts?.selector } });
    },
    async press(key) {
      checks.pressKey(key);
      await callHost("tab", { tabId, method: "press", payload: { key } });
    },
    async scroll(opts) {
      await callHost("tab", { tabId, method: "scroll", payload: opts ?? {} });
    },
    async screenshot(opts) {
      const value = await callHost("tab", { tabId, method: "screenshot", payload: { emit: opts?.emit !== false } });
      return publish({ width: value?.width, height: value?.height, mimeType: value?.mimeType });
    },
    async snapshot() { return callHost("tab", { tabId, method: "snapshot", payload: {} }); },
    async content() { return callHost("tab", { tabId, method: "content", payload: {} }); },
    async wait(opts) { await callHost("tab", { tabId, method: "wait", payload: opts ?? {} }); },
    async url() { return callHost("tab", { tabId, method: "url", payload: {} }); },
    async title() { return callHost("tab", { tabId, method: "title", payload: {} }); },
    markDeliverable() { return callHost("tab", { tabId, method: "markDeliverable", payload: {} }); },
    markHandoff() { return callHost("tab", { tabId, method: "markHandoff", payload: {} }); },
  });
}

const cua = makeCua();
cua.computer = makeComputer();
cua.browsers = makeBrowsers();
cua.screen = makeScreen();

context.cua = cua;
context.agent = publish({
  documentation: makeDocumentation(),
  browsers: cua.browsers,
});
installNodeRepl();
context.global = context;
context[Symbol("kPerContextModuleId")] = 1;

const checks = vm.runInContext(`({
  getApp(target) {
    if (typeof target !== "string" || target.trim() === "") {
      throw new TypeError("macOS getApp requires an app name, path, or bundle ID.");
    }
  },
  pressKey(key) {
    if (typeof key !== "string") throw new Error("Cannot read properties of undefined (reading 'trim')");
  },
  computerState(args) {
    if (args == null || typeof args !== "object" || Array.isArray(args) || typeof args.app !== "string") {
      throw new TypeError("get_app_state needs app as a plain string property");
    }
  },
  getTab(ref) {
    if (ref == null || ref === "" || (typeof ref === "object" && ref.id == null && ref.tabId == null)) {
      throw new Error("Tab not found in browser 1.");
    }
  },
})`, context);

function synthetic(identifier, names, assign) {
  const exported = [...names];
  return new vm.SyntheticModule(exported, function assignExports() {
    assign(this);
  }, { context, identifier });
}

async function nativeModule(specifier) {
  const identifier = `opensky-builtin:${specifier}`;
  if (nativeCache.has(identifier)) return nativeCache.get(identifier);
  const ns = await import(specifier);
  const names = [...new Set(["default", ...Object.keys(ns)])];
  const mod = synthetic(identifier, names, (module) => {
    for (const name of names) {
      if (name === "default") module.setExport("default", ns.default ?? ns);
      else module.setExport(name, ns[name]);
    }
  });
  nativeCache.set(identifier, mod);
  return mod;
}

// Node refuses a subpath the package's "exports" does not list. Bun resolves it
// anyway, so under Bun the same rule is applied here and the message is Node's.
function exportsNotExported(specifier, dir) {
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  const subpath = `.${specifier.slice(name.length)}`;
  const manifest = path.join(dir, name, "package.json");
  let exported;
  try {
    exported = JSON.parse(readFileSync(manifest, "utf8")).exports;
  } catch {
    return null;
  }
  if (exported == null) return null;
  const table = typeof exported === "object" && !Array.isArray(exported) && Object.keys(exported).some((key) => key.startsWith("."))
    ? exported
    : { ".": exported };
  const listed = Object.keys(table).some((key) => {
    if (key === subpath) return true;
    const star = key.indexOf("*");
    return star >= 0 && subpath.startsWith(key.slice(0, star)) && subpath.endsWith(key.slice(star + 1)) && subpath.length >= key.length - 1;
  });
  if (listed) return null;
  return `Package subpath '${subpath}' is not defined by "exports" in ${manifest}`;
}

function resolvePackage(specifier) {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.includes(":")) return null;
  let exportError = null;
  for (const dir of state.dirs) {
    if (process.versions.bun) {
      const refusal = exportsNotExported(specifier, dir);
      if (refusal) {
        exportError = new Error(refusal);
        continue;
      }
    }
    try {
      const resolved = createRequire(path.join(path.dirname(dir), "package.json")).resolve(specifier);
      if (existsSync(resolved)) return pathToFileURL(resolved).href;
    } catch (error) {
      if (error?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") exportError = error;
    }
  }
  if (exportError) throw new Error(exportError.message);
  return null;
}

function scriptFile(specifier) {
  return /\.(?:js|mjs)$/i.test(specifier.split(/[?#]/, 1)[0]);
}

function unsupportedFile(specifier) {
  throw new Error(`Unsupported import specifier ${JSON.stringify(specifier)} in this runtime. Only .js and .mjs files are supported.`);
}

function unsupportedSpecifier(specifier) {
  throw new Error(`Unsupported import specifier ${JSON.stringify(specifier)} in this runtime. Use a package name like "lodash" or "@scope/pkg", or a relative/absolute/file:// .js/.mjs path.`);
}

function missingModule(specifier) {
  throw new Error(`Module not found: ${specifier}`);
}

function moduleURL(mod) {
  return mod?.url || mod?.identifier || null;
}

function packageType(pathname) {
  let dir = path.dirname(pathname);
  for (let depth = 0; depth < 8; depth += 1) {
    const spec = path.join(dir, "package.json");
    if (existsSync(spec)) {
      try {
        const parsed = JSON.parse(readFileSync(spec, "utf8"));
        return parsed?.type === "module" ? "module" : "commonjs";
      } catch {
        return "commonjs";
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "commonjs";
}

function hasEsmSyntax(code) {
  const source = String(code)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^\\])\/\/.*$/gm, "$1")
    .replace(/'(?:\\.|[^'\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\n])*"/g, '""')
    .replace(/`(?:\\.|[^`])*`/g, "``");
  // `module.exports` contains the letters "export" but is not an export keyword.
  return /(?:^|[^\w$])(?:import|export)(?![\w$])/m.test(source);
}

function isCommonJS(pathname) {
  if (pathname.endsWith(".cjs")) return true;
  if (pathname.endsWith(".mjs")) return false;
  if (!pathname.endsWith(".js")) return false;
  if (packageType(pathname) === "module") return false;
  // Node treats a .js file with no package type as ESM when the source has import/export.
  return !hasEsmSyntax(readFileSync(pathname, "utf8"));
}

function loadCommonJS(pathname) {
  const href = pathToFileURL(pathname).href;
  const exported = createRequire(href)(pathname);
  // Node's ESM→CJS interop exposes module.exports as `default` only.
  // `module.exports = { v }` does not hoist `v` onto the namespace.
  const mod = synthetic(href, ["default"], (module) => {
    module.setExport("default", exported);
  });
  modules.set(href, mod);
  return mod;
}

function loadUserFile(pathname) {
  const href = pathToFileURL(pathname).href;
  if (modules.has(href)) return modules.get(href);
  if (isCommonJS(pathname)) return loadCommonJS(pathname);
  const code = readFileSync(pathname, "utf8");
  const mod = new vm.SourceTextModule(code, {
    context,
    identifier: href,
    importModuleDynamically: dynamicLinker,
  });
  modules.set(href, mod);
  return mod;
}

function builtinImport(specifier) {
  if (specifier === "process" || specifier === "node:process") return null;
  if (specifier.startsWith("node:")) return specifier;
  if (BUILTINS.has(specifier)) return `node:${specifier}`;
  return null;
}

/** The host turned modules off (modulesEnv): no import, no fetch, and the objects a cell is handed from out here
 *  build no code from strings either, as the cell's own don't. */
function turnModulesOff() {
  state.modules = false;
  const refuse = () => { throw new Error(NO_MODULES_MESSAGE); };
  context.fetch = asRealmFunction(refuse);
  const noCode = () => { throw new EvalError("Code generation from strings disallowed for this context"); };
  for (const made of [function () {}, async function () {}, function* () {}, async function* () {}]) {
    Object.defineProperty(Object.getPrototypeOf(made), "constructor", { value: noCode, writable: false, configurable: false });
  }
}

async function dynamicLinker(specifier, referencingModule) {
  const mod = await linker(specifier, referencingModule);
  if (mod.status === "unlinked") await mod.link(dynamicLinker);
  if (mod.status === "linked") await mod.evaluate();
  return mod;
}

async function linker(specifier, referencingModule) {
  if (specifier === "node:process" || specifier === "process") {
    throw new Error(`Importing module ${JSON.stringify(specifier)} is not allowed in this runtime`);
  }
  if (specifier === prevUrl && prevModule) return prevModule;
  if (!state.modules) throw new Error(NO_MODULES_MESSAGE);
  const builtin = builtinImport(specifier);
  if (builtin) {
    try {
      return await nativeModule(builtin);
    } catch (error) {
      const message = String(error?.message ?? "");
      if (error?.code === "ERR_UNKNOWN_BUILTIN_MODULE" || message.includes("No such built-in module")) {
        throw new Error(`No such built-in module: ${specifier}`);
      }
      throw error;
    }
  }
  if (/^(?:data|https?|blob):/i.test(specifier)) unsupportedSpecifier(specifier);
  if (specifier.startsWith("file:")) {
    if (!scriptFile(specifier)) unsupportedFile(specifier);
    let pathname;
    try {
      pathname = fileURLToPath(specifier);
    } catch {
      unsupportedFile(specifier);
    }
    if (!existsSync(pathname)) missingModule(specifier);
    return loadUserFile(pathname);
  }
  if (specifier.startsWith("/")) {
    if (!scriptFile(specifier)) unsupportedFile(specifier);
    if (!existsSync(specifier)) missingModule(specifier);
    return loadUserFile(specifier);
  }
  if (specifier.startsWith(".")) {
    if (!scriptFile(specifier)) unsupportedFile(specifier);
    const base = moduleURL(referencingModule);
    if (!base) missingModule(specifier);
    const pathname = fileURLToPath(new URL(specifier, base));
    if (!existsSync(pathname)) missingModule(specifier);
    return loadUserFile(pathname);
  }
  const packaged = resolvePackage(specifier);
  if (packaged) return loadUserFile(fileURLToPath(packaged));
  missingModule(specifier);
}

function declaredBindings(code) {
  const items = [];
  for (const line of code.split("\n")) {
    const match = /^(?:export\s+)?(async\s+function|function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (!match) continue;
    const kind = match[1] === "async function" ? "function" : match[1];
    items.push({ kind, name: match[2] });
  }
  return items;
}

function exportTop(code) {
  return code.replace(/^(async\s+function|function|class|const|let|var)\s+/gm, "export $1 ");
}

function formatSyntax(error, code) {
  let message = String(error.message).replace(/^Unexpected token (?!:)/, "Unexpected token: ");
  const marked = /Unexpected token: (?:'([^']*)'|"([^"]*)"|(\S+))/.exec(message);
  const token = marked ? (marked[1] ?? marked[2] ?? marked[3] ?? ";") : ";";
  const at = Math.max(0, code.indexOf(token));
  const before = code.slice(0, at);
  const line = before.split("\n").length;
  const col = at - (before.lastIndexOf("\n") + 1);
  return `[${line}:${col}-${line}:${col + Math.max(token.length, 1)}]: ${message}`;
}

function classifyError(error) {
  const message = String(error?.message ?? "");
  if (/not allowed in this runtime|Module not found:|No such built-in module:|Unsupported import specifier |Package subpath /.test(message)) return "import_error";
  if (error?.name === "SyntaxError") return "syntax_error";
  if (error?.name === "ReferenceError") return "reference_error";
  if (error?.name === "TypeError" || /invalid type|invalid value|invalid params|must be|must include|expected a /i.test(message)) return "type_error";
  return "unknown";
}

function errorText(error, code) {
  const name = error?.name;
  if (name === "SyntaxError") return formatSyntax(error, code);
  if (error && typeof error.message === "string" && (name === "Error" || name === "EvalError" || name === "TypeError" || name === "ReferenceError" || name === "RangeError")) {
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

async function runCell(code) {
  const source = String(code ?? "");
  const bindings = declaredBindings(source);
  const declared = bindings.map((binding) => binding.name);
  for (const binding of bindings) {
    if (binding.kind === "const" && constNames.has(binding.name)) {
      writeValue(`Warning: ${binding.name} was declared with const; use let for reassignable variables.\n`);
    }
  }
  const imports = [...known].filter((name) => !declared.includes(name));
  const header = imports.length && prevUrl
    ? `import { ${imports.join(", ")} } from ${JSON.stringify(prevUrl)};\n`
    : "";
  const body = source.trim() ? exportTop(source) : "export {}";
  const reexport = imports.map((name) => `export { ${name} };`).join("\n");
  const text = `${header}${body}\n${reexport}\n`;
  generation += 1;
  const url = pathToFileURL(path.join(tmpdir(), `opensky-cell-${process.pid}-${generation}.mjs`)).href;
  let mod;
  try {
    mod = new vm.SourceTextModule(text, {
      context,
      identifier: url,
      importModuleDynamically: dynamicLinker,
    });
  } catch (error) {
    throw Object.assign(error, { syntax: true });
  }
  await mod.link(linker);
  await mod.evaluate();
  for (const binding of bindings) {
    known.add(binding.name);
    if (binding.kind === "const") constNames.add(binding.name);
    else constNames.delete(binding.name);
  }
  if (imports.length) {
    for (const name of imports) known.add(name);
  }
  prevUrl = url;
  prevModule = mod;
  modules.set(url, mod);
}

function resetKernel() {
  known = new Set();
  constNames = new Set();
  prevUrl = null;
  prevModule = null;
  modules.clear();
  generation = 0;
}

parentPort.on("message", async (msg) => {
  if (msg.op === "init") {
    state.target = msg.target ?? state.target;
    state.words = msg.words ?? null;
    state.dirs = msg.dirs ?? [];
    state.host = msg.host ?? null;
    state.browserOnly = msg.browserOnly === true;
    state.extension = msg.extension !== false;
    if (msg.modules === false) turnModulesOff();
    cua.computer.target = state.target;
    parentPort.postMessage({ op: "ready" });
    return;
  }
  if (msg.op === "dirs") {
    state.dirs = msg.dirs ?? [];
    return;
  }
  if (msg.op === "reset") {
    resetKernel();
    parentPort.postMessage({ op: "reset-done", id: msg.id });
    return;
  }
  if (msg.op === "host-result") {
    const pending = hostPending.get(msg.id);
    if (!pending) return;
    hostPending.delete(msg.id);
    if (msg.ok) pending.resolve(msg.value);
    else pending.reject(hostError(msg.error ?? "Error"));
    return;
  }
  if (msg.op !== "eval") return;
  state.chunks = [];
  state.images = [];
  state.emits = [];
  state.output = [];
  state.rewrite = false;
  state.meta = msg.meta ?? {};
  state.access = msg.access === true;
  installNodeRepl();
  try {
    state.extension = msg.extension !== false;
    await runCell(msg.code);
    parentPort.postMessage({
      op: "result",
      id: msg.id,
      text: state.chunks.join(""),
      images: state.images,
      emits: state.emits,
      output: state.output,
      isError: false,
      rewrite: state.rewrite,
    });
  } catch (error) {
    parentPort.postMessage({
      op: "result",
      id: msg.id,
      text: errorText(error, String(msg.code ?? "")),
      images: [],
      emits: state.emits,
      output: [{ type: "text", text: errorText(error, String(msg.code ?? "")), kind: "write" }, ...state.output.filter((item) => item.kind === "emit" || item.type === "image")],
      isError: true,
      errorKind: classifyError(error),
      invalidApp: String(error?.message ?? "").startsWith("Invalid app:"),
      rewrite: state.rewrite,
    });
  }
});
