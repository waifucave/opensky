import { randomBytes } from "node:crypto";
import { checkBrowserStep, refuseStopped } from "../call-context.mjs";
import { SkyError } from "../errors.mjs";
import { normalizeKeySpec, splitCombo } from "../keys.mjs";
import { pngSize } from "../png.mjs";
import { assertPageUrl, CDP_EVENTS, isOpenskyGroup } from "./cdp-policy.mjs";
import { collectNodes, fieldFactsBySelector, focusedSecureField, selectorPoint, serializeDocument, setFieldAtPoint, setFieldBySelector } from "./page-dom.mjs";

export const SECURE_FIELD_MESSAGE = "That is a password or payment field. Nothing types into one or reads its value; ask the person to fill it in themselves.";
export const FRAME_FOCUS_MESSAGE = "The focus is inside a frame on the page, which can't be looked into, so it could be a password or payment field. Click a field on the page itself, or pass its selector, and type again.";
export const PICKER_MESSAGE = "That opens a native menu or picker, which can't be driven here. Use select(...) to choose in a drop-down, or type(text, { selector }) with the date, time or colour to set a picker field directly.";
export const FILE_CHOOSER_MESSAGE = "That opens a file chooser, which can't be used here. Ask the person to choose the file in the browser themselves.";

export const NO_FOCUS_MESSAGE = "No field on the page has the focus, so nothing was typed. Click a field first, or pass its selector.";

/** What stands in the way of a click on an element (`reach` in page-dom.mjs), or its place. `what` names it at the beginning of a sentence. */
export function placeOf(at, what) {
  if (at.hidden) throw new SkyError("element_not_in_view", `${what} is hidden on the page now. Nothing was done.`);
  if (at.away) throw new SkyError("element_not_in_view", `${what} can't be brought into the window. Nothing was done.`);
  if (at.covered) throw new SkyError("element_not_in_view", `${what} is covered by something else on the page now: ${at.covered}. Nothing was done; look at the page, and close or scroll away what is over it.`);
  return at;
}

/** Whether a click, or a text (`typing`), may go to a numbered element at all. */
export function checkNode(node, index, typing = false) {
  if (!node || node.changed) return node;
  if (node.inputType === "file") throw new SkyError("not_allowed", FILE_CHOOSER_MESSAGE);
  if (node.picker) throw new SkyError("not_allowed", PICKER_MESSAGE);
  if (typing && node.secure) throw new SkyError("not_allowed", SECURE_FIELD_MESSAGE);
  if (typing && !node.takesText) throw new SkyError("not_editable", `Element ${index} (${node.role}) is no field that takes text. Nothing was clicked or typed; give the number of the field itself.`);
  return node;
}

/** Where a numbered element of the page is now. */
export function placeOfNode(node, index) {
  if (node?.changed) {
    const next = node.current?.length ? "choose from the current controls below" : "take a new snapshot";
    const why = node.reason ? " (" + node.reason + ")" : "";
    const message = `Element ${index} was ${node.was} and is ${node.changed} now${why}, so nothing was done — ${next} or name the element by a selector.`;
    throw new SkyError("element_not_found", [message, ...(node.current || [])].join("\n"));
  }
  if (!node) throw new SkyError("element_not_found", `No element_index ${index} in the page's last snapshot, or it is gone since. Nothing was done; take a new snapshot and use its numbers.`);
  return placeOf(node.at, `Element ${index}`);
}

const MOD_BIT = { alt: 1, ctrl: 2, super: 4, shift: 8 };
const MOD_KEY = {
  ctrl: { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  alt: { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 },
  shift: { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
  super: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
};
const SPECIAL_KEY = {
  Return: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  BackSpace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  Page_Up: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  Page_Down: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  Up: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  Down: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  Left: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  Right: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
};

// Both attaches must finish releasing a chord even if Stop arrives between keys.
export async function pressChord(key, send) {
  const parts = splitCombo(normalizeKeySpec(key));
  const mods = parts.filter((part) => MOD_KEY[part]);
  const keys = parts.filter((part) => !MOD_KEY[part]);
  let modifiers = 0;
  const held = [];
  try {
    for (const mod of mods) {
      await send("keyDown", MOD_KEY[mod], modifiers, false);
      held.push(mod);
      modifiers |= MOD_BIT[mod];
    }
    const shift = mods.includes("shift");
    for (const name of keys) {
      const info = keyInfo(name, { shift });
      await send("keyDown", info, modifiers, true);
      await send("keyUp", info, modifiers, false);
    }
  } finally {
    for (const mod of held.reverse()) {
      modifiers &= ~MOD_BIT[mod];
      await send("keyUp", MOD_KEY[mod], modifiers, false);
    }
  }
}

const DOCS = [
  "This browser is the user's Chrome, Edge, Brave, Arc, or another Chromium browser.",
  "Only tabs opened here are driven. They stay in a group of their own.",
  "Page script runs in an isolated world named winter. It never runs in the page's main world.",
].join("\n");

export class ExtensionBrowser {
  constructor(client, viewport) {
    this.name = "extension";
    this.client = client;
    this.viewport = { ...viewport };
    this.disconnected = false;
    this.playwright = null;
    this.pages = [];
    this.sessionId = `osky_${randomBytes(8).toString("hex")}`;
    this.tabs = {
      new: (url) => this.#newTab(url),
      list: () => this.#list(),
    };
    this.stopRelease = client.onRelease(() => {
      this.disconnected = true;
      for (const tab of this.pages) tab.closed = true;
    });
    this.stopNotes = client.onNotification((message) => {
      for (const tab of this.pages) tab.deliver(message);
    });
  }

  documentation() {
    return DOCS;
  }

  assertConnected() {
    if (this.disconnected || this.client.released) {
      throw new SkyError("browser_disconnected", "The browser extension disconnected");
    }
  }

  async close() {
    for (const tab of [...this.pages]) {
      if (!tab.closed) await tab.close().catch(() => {});
    }
    this.disconnected = true;
    this.stopRelease?.();
    this.stopNotes?.();
    await this.client.close();
  }

  async #newTab(url = "about:blank") {
    this.assertConnected();
    assertPageUrl(url);
    refuseStopped();
    const result = await this.client.request("tabs.create", {
      url,
      sessionId: this.sessionId,
      sessionTitle: "work",
    });
    const described = result?.tab;
    if (!described?.tabKey) throw new SkyError("driver_error", "tabs.create did not return a tab");
    if (described.agent === false || !isOpenskyGroup(described.group)) {
      throw new SkyError("not_allowed", "Refusing a tab that is not in an opensky group");
    }
    const tab = new ExtensionTab(this, described);
    this.pages.push(tab);
    try {
      await tab.prepare();
      await tab.waitForDocument();
    } catch (error) {
      tab.closed = true;
      await this.client.request("tabs.close", { tabKey: tab.tabKey }).catch(() => {});
      throw error;
    }
    return tab;
  }

  async #list() {
    this.assertConnected();
    const result = await this.client.request("tabs.list", {});
    const mine = new Set(this.pages.filter((tab) => !tab.closed).map((tab) => tab.tabKey));
    return (result?.tabs ?? []).filter((tab) => mine.has(tab.tabKey) && tab.agent !== false && isOpenskyGroup(tab.group));
  }
}

class ExtensionTab {
  constructor(browser, described) {
    this.browser = browser;
    this.client = browser.client;
    this.tabKey = String(described.tabKey);
    this.urlCache = described.url || "about:blank";
    this.titleCache = described.title || "";
    this.viewport = {
      width: browser.viewport?.width ?? 1280,
      height: browser.viewport?.height ?? 720,
    };
    this.closed = false;
    this.stoppedByUser = false;
    this.attached = false;
    this.contextId = null;
    this.playwright = null;
    this.loadWaiters = [];
    this.loadTimeoutMs = 10_000;
  }

  info() {
    return { url: this.urlCache, title: this.titleCache, closed: this.closed, tabKey: this.tabKey };
  }

  deliver(message) {
    const key = message.params?.tabKey;
    if (key != null && String(key) !== this.tabKey) return;
    if (message.method === "tab.gone") this.closed = true;
    if (message.method === "stop.pressed") this.stoppedByUser = true;
    if (message.method === "debugger.detached") {
      this.attached = false;
      if (message.params?.reason === "canceled_by_user") this.stoppedByUser = true;
    }
    if (message.method === "cdp.event") this.#onEvent(message.params?.method, message.params?.params ?? {});
  }

  async prepare() {
    this.#alive();
    const attached = await this.client.request("debugger.attach", { tabKey: this.tabKey });
    const [width, height] = attached?.viewport ?? [];
    if (Number.isInteger(width) && Number.isInteger(height)) {
      this.viewport = { width, height };
    }
    this.dpr = attached?.dpr ?? 1;
    this.attached = true;
    await this.client.request("cdp.subscribe", { tabKey: this.tabKey, events: CDP_EVENTS });
    await this.#ensureWorld();
    await this.#rememberPage();
    await this.#overlay();
  }

  async goto(url) {
    this.#alive();
    assertPageUrl(url);
    this.contextId = null;
    const loaded = this.#expectLoad();
    await this.#cdp("Page.navigate", { url });
    await loaded;
    this.urlCache = url;
    await this.#ensureWorld();
    return this.url();
  }

  async url() {
    this.#alive();
    await this.#readUrl();
    return this.urlCache;
  }

  async title() {
    this.#alive();
    await this.#readTitle();
    return this.titleCache;
  }

  async content() {
    this.#alive();
    return this.#eval(`(${serializeDocument.toString()})()`);
  }

  async waitForDocument() {
    this.#alive();
    const deadline = Date.now() + this.loadTimeoutMs;
    do {
      let ready = null;
      let title = null;
      try {
        ready = await this.#eval("document.readyState");
      } catch {
        ready = null;
      }
      try {
        title = await this.#eval("document.title");
      } catch {
        title = null;
      }
      if (typeof title === "string") this.titleCache = title;
      const blank = !this.urlCache || this.urlCache === "about:blank";
      const settled = ready === "complete" || ready === "interactive";
      const titled = typeof title === "string" && title.length > 0;
      if ((settled && (titled || blank)) || (titled && ready == null)) break;
      if (Date.now() >= deadline) break;
      await delay(40);
    } while (Date.now() < deadline);
    await this.#rememberPage();
  }

  async click(target) {
    this.#alive();
    const node = await this.#checkedClickNode(target);
    let point = target;
    if (target?.selector) {
      point = await this.#selectorPoint(target.selector);
      point = { ...point, button: target.button, clickCount: target.clickCount };
    } else if (target?.element_index != null) {
      point = { ...placeOfNode(node, target.element_index), button: target.button, clickCount: target.clickCount };
    }
    await this.#clickAt(point.x, point.y, point.button ?? "left", point.clickCount ?? 1);
  }

  async type(text, options = {}) {
    this.#alive();
    if (options.selector) {
      const verdict = await this.#eval(`(${setFieldBySelector.toString()})(${JSON.stringify(options.selector)},${JSON.stringify(String(text))},"set")`);
      if (verdict === "ok") return;
      if (verdict === "secure") throw new SkyError("not_allowed", SECURE_FIELD_MESSAGE);
      if (verdict === "file") throw new SkyError("not_allowed", FILE_CHOOSER_MESSAGE);
      const point = await this.#selectorPoint(options.selector);
      await this.#clickAt(point.x, point.y, "left", 1);
    }
    await this.#refuseSecureFocus(true);
    await this.#overlay();
    await this.#cdp("Input.insertText", { text: String(text) });
  }

  async select(target, value) {
    this.#alive();
    const option = String(value ?? "");
    let verdict;
    if (target?.selector) {
      verdict = await this.#eval(`(${setFieldBySelector.toString()})(${JSON.stringify(target.selector)},${JSON.stringify(option)},"select")`);
    } else if (target?.element_index != null || typeof target === "number") {
      const index = typeof target === "number" ? target : target.element_index;
      const point = placeOfNode((await this.#nodes(index)).find((item) => item.index === index), index);
      verdict = await this.#eval(`(${setFieldAtPoint.toString()})(${point.x},${point.y},${JSON.stringify(option)},"select")`);
    } else {
      throw new SkyError("invalid_argument", "select names a drop-down by selector or snapshot element number, like select({ selector: \"#country\" }, \"Canada\")");
    }
    if (verdict === "ok") return;
    if (verdict === "secure") throw new SkyError("not_allowed", SECURE_FIELD_MESSAGE);
    if (verdict === "missing") throw new SkyError("element_not_found", "No element matches that selector");
    if (verdict === "missing-option") throw new SkyError("element_not_found", `No option ${JSON.stringify(option)} in that drop-down.`);
    throw new SkyError("not_allowed", "That isn't a drop-down that can be chosen in here; pass the drop-down's selector or snapshot element number.");
  }

  // The checked node also supplies the point, so a number is looked up once: in the page's last snapshot.
  async #checkedClickNode(target) {
    if (target?.selector) {
      const facts = await this.#eval(`(${fieldFactsBySelector.toString()})(${JSON.stringify(target.selector)})`);
      if (facts?.file) throw new SkyError("not_allowed", FILE_CHOOSER_MESSAGE);
      if (facts?.picker) throw new SkyError("not_allowed", PICKER_MESSAGE);
      return;
    }
    if (target?.element_index != null || typeof target === "number") {
      const index = typeof target === "number" ? target : target.element_index;
      const node = (await this.#nodes(index)).find((item) => item.index === index);
      return checkNode(node, index, target.typing === true);
    }
  }

  async press(key) {
    this.#alive();
    await this.#refuseSecureFocus();
    await this.#overlay();
    await pressChord(key, (...args) => this.#key(...args));
  }

  async scroll(options = {}) {
    this.#alive();
    const x = options.x ?? this.viewport.width / 2;
    const y = options.y ?? this.viewport.height / 2;
    const delta = deltas(options);
    await this.#overlay({ x, y, kind: "scroll" });
    await this.#cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.#cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: delta.x, deltaY: delta.y });
  }

  async screenshot() {
    this.#alive();
    const width = this.viewport.width;
    const height = this.viewport.height;
    // Winter removes the border, cursor, and pill when overlay.active is false.
    // Give the compositor a frame to drop those pixels before the surface capture.
    await this.#overlay({ active: false });
    try {
      await delay(OVERLAY_SETTLE_MS);
      const origin = await this.#viewportOrigin();
      const shot = await this.#cdp("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: false,
        clip: { x: origin.x, y: origin.y, width, height, scale: 1 },
      });
      const bytes = Buffer.from(shot.data, "base64");
      const size = pngSize(bytes);
      if (size.width !== width || size.height !== height) {
        throw new SkyError(
          "screenshot_size",
          `Screenshot is ${size.width}x${size.height}, viewport is ${width}x${height}`,
        );
      }
      return { bytes, ...size, mimeType: "image/png" };
    } finally {
      await this.#overlay();
    }
  }

  async snapshot() {
    this.#alive();
    const nodes = await this.#nodes();
    return nodes.map((node) => {
      const pad = "  ".repeat(node.depth);
      return `${pad}[${node.index}] ${node.role} ${JSON.stringify(node.name)} bounds=${node.bounds.x},${node.bounds.y},${node.bounds.width},${node.bounds.height}`;
    }).join("\n");
  }

  async wait(options = {}) {
    this.#alive();
    if (options.selector) {
      const deadline = Date.now() + (options.timeoutMs ?? 10_000);
      while (Date.now() < deadline) {
        const found = await this.#eval(`Boolean(document.querySelector(${JSON.stringify(options.selector)}))`);
        if (found) break;
        if (Date.now() + 50 >= deadline) {
          throw new SkyError("element_not_found", `Timed out waiting for ${options.selector}`);
        }
        await delay(50);
      }
    }
    if (options.ms) await delay(options.ms);
  }

  async close() {
    this.#alive();
    this.closed = true;
    await this.client.request("tabs.close", { tabKey: this.tabKey });
  }

  #alive() {
    this.browser.assertConnected();
    if (this.closed) throw new SkyError("tab_closed", "This tab is closed");
    if (this.stoppedByUser) {
      throw new SkyError("not_allowed", "the user stopped the work in this tab");
    }
  }

  async #refuseSecureFocus(typing = false) {
    const verdict = await this.#eval(`(${focusedSecureField.toString()})()`);
    if (verdict === "secure") throw new SkyError("not_allowed", SECURE_FIELD_MESSAGE);
    if (verdict === "frame") throw new SkyError("not_allowed", FRAME_FOCUS_MESSAGE);
    if (typing && verdict === "none") throw new SkyError("not_editable", NO_FOCUS_MESSAGE);
  }

  async #ensureWorld() {
    if (this.contextId != null) return;
    await this.#cdp("Runtime.enable", {});
    await this.#cdp("Page.enable", {});
    const tree = await this.#cdp("Page.getFrameTree", {});
    const frameId = tree?.frameTree?.frame?.id;
    if (!frameId) throw new SkyError("cdp_error", "Page.getFrameTree did not return a frame");
    const created = await this.#cdp("Page.createIsolatedWorld", { frameId, worldName: "winter" });
    if (created?.executionContextId == null) {
      throw new SkyError("cdp_error", "Page.createIsolatedWorld did not return a context");
    }
    this.contextId = created.executionContextId;
  }

  async #rememberPage() {
    await this.#readUrl();
    await this.#readTitle();
  }

  async #readUrl() {
    try {
      const value = await this.#eval("location.href");
      if (typeof value === "string" && value) this.urlCache = value;
    } catch {
      // Keep the last URL the extension reported.
    }
  }

  async #readTitle() {
    try {
      const value = await this.#eval("document.title");
      if (typeof value === "string") this.titleCache = value;
    } catch {
      // Keep the last title the extension reported.
    }
  }

  async #eval(expression) {
    await this.#ensureWorld();
    const evaluated = await this.#cdp("Runtime.evaluate", {
      expression,
      contextId: this.contextId,
      returnByValue: true,
      awaitPromise: true,
    });
    if (evaluated?.exceptionDetails) {
      throw new SkyError("cdp_error", evaluated.exceptionDetails.text || "Page script failed", evaluated.exceptionDetails);
    }
    return evaluated?.result?.value;
  }

  async #cdp(method, params) {
    checkBrowserStep(method, params);
    const answer = await this.client.request("cdp.send", { tabKey: this.tabKey, method, params });
    return answer?.result ?? answer;
  }

  async #overlay(options = {}) {
    const active = options.active !== false;
    const cursor = options.x != null && options.y != null
      ? { x: options.x, y: options.y, kind: options.kind }
      : undefined;
    try {
      await this.client.request("overlay", {
        tabKey: this.tabKey,
        active,
        ...(cursor ? { cursor } : {}),
      });
    } catch {
      // The working pill is an indicator. A refused overlay still leaves the action to run.
    }
  }

  async #clickAt(x, y, button, clickCount) {
    const name = mapButton(button);
    await this.#overlay({ x, y, kind: "click" });
    await this.#cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.#cdp("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: name,
      clickCount,
      buttons: buttonBit(name),
    });
    await this.#cdp("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: name,
      clickCount,
      buttons: 0,
    });
  }

  async #key(type, info, modifiers, includeText) {
    const params = {
      type,
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.windowsVirtualKeyCode,
      modifiers,
    };
    if (includeText && info.text) params.text = info.text;
    await this.#cdp("Input.dispatchKeyEvent", params);
  }

  async #viewportOrigin() {
    try {
      const metrics = await this.#cdp("Page.getLayoutMetrics", {});
      const viewport = metrics?.cssVisualViewport ?? metrics?.visualViewport ?? {};
      const x = Number(viewport.pageX);
      const y = Number(viewport.pageY);
      return {
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
      };
    } catch {
      return { x: 0, y: 0 };
    }
  }

  async #selectorPoint(selector) {
    const point = await this.#eval(`(${selectorPoint.toString()})(${JSON.stringify(selector)})`);
    if (!point) throw new SkyError("element_not_found", `No element matches ${selector}`);
    return placeOf(point, `The first element that matches ${selector}`);
  }

  async #nodes(index) {
    if (index !== undefined && !Number.isInteger(index)) return [];
    const nodes = await this.#eval(`(${collectNodes.toString()})(${index ?? null},${this.nextNumber ?? 0})`) ?? [];
    for (const node of nodes) this.nextNumber = Math.max(this.nextNumber ?? 0, node.next ?? 0, node.index + 1);
    return nodes;
  }

  #expectLoad() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.loadWaiters = this.loadWaiters.filter((item) => item !== done);
        reject(new SkyError("timeout", "Timed out waiting for the page to load"));
      }, this.loadTimeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.loadWaiters.push(done);
    });
  }

  #resolveLoad() {
    const waiters = this.loadWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  #onEvent(method, params) {
    if (method === "Page.frameNavigated" && !params.frame?.parentId) {
      this.contextId = null;
      if (params.frame?.url) this.urlCache = params.frame.url;
    }
    if (method === "Page.loadEventFired" || (method === "Page.lifecycleEvent" && params.name === "load")) {
      this.#resolveLoad();
    }
    if (method === "Inspector.detached" && (params.reason === "canceled_by_user" || params.reason === "cancelled_by_user")) {
      this.stoppedByUser = true;
    }
    if (method === "Page.javascriptDialogOpening") {
      this.#cdp("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
    }
    if (method === "Runtime.executionContextsCleared") this.contextId = null;
  }
}

const SHIFTED_PUNCTUATION = {
  "`": "~",
  "1": "!",
  "2": "@",
  "3": "#",
  "4": "$",
  "5": "%",
  "6": "^",
  "7": "&",
  "8": "*",
  "9": "(",
  "0": ")",
  "-": "_",
  "=": "+",
  "[": "{",
  "]": "}",
  "\\": "|",
  ";": ":",
  "'": "\"",
  ",": "<",
  ".": ">",
  "/": "?",
};

const OVERLAY_SETTLE_MS = 50;

export function keyInfo(name, { shift = false } = {}) {
  if (SPECIAL_KEY[name]) return SPECIAL_KEY[name];
  if (name.length === 1) {
    const upper = name.toUpperCase();
    const code = /[a-z]/i.test(name) ? `Key${upper}` : /[0-9]/.test(name) ? `Digit${name}` : name;
    const typed = shift ? shiftedChar(name) : name;
    return { key: typed, code, windowsVirtualKeyCode: upper.charCodeAt(0), text: typed };
  }
  return { key: name, code: name, windowsVirtualKeyCode: 0 };
}

function shiftedChar(name) {
  if (/^[a-z]$/.test(name)) return name.toUpperCase();
  return SHIFTED_PUNCTUATION[name] ?? name;
}

function mapButton(button) {
  if (button === "wheel" || button === "middle" || button === "m") return "middle";
  if (button === "right" || button === "r") return "right";
  if (button === "left" || button === "l") return "left";
  throw new SkyError("unsupported_button", `${button} is not a mouse button`);
}

function buttonBit(name) {
  if (name === "right") return 2;
  if (name === "middle") return 4;
  return 1;
}

function deltas(options) {
  if (options.deltaX != null || options.deltaY != null) {
    return { x: options.deltaX ?? 0, y: options.deltaY ?? 0 };
  }
  const pages = options.pages ?? 1;
  const pixels = Math.round(pages * 100);
  const direction = options.direction ?? "down";
  if (direction === "up" || direction === "u") return { x: 0, y: -pixels };
  if (direction === "down" || direction === "d") return { x: 0, y: pixels };
  if (direction === "left" || direction === "l") return { x: -pixels, y: 0 };
  if (direction === "right" || direction === "r") return { x: pixels, y: 0 };
  throw new SkyError("invalid_argument", `Unknown scroll direction ${direction}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
