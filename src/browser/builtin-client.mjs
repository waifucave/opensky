import { chmod, mkdir, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { SkyError } from "../errors.mjs";
import { normalizeKeySpec, splitCombo } from "../keys.mjs";
import { assertPageUrl } from "./cdp-policy.mjs";
import { FILE_CHOOSER_MESSAGE, FRAME_FOCUS_MESSAGE, PICKER_MESSAGE, SECURE_FIELD_MESSAGE, keyInfo } from "./extension-session.mjs";
import { collectNodes, fieldFactsBySelector, focusedSecureField, selectorPoint, serializeDocument, setFieldAtPoint, setFieldBySelector } from "./page-dom.mjs";
import { isPipePath } from "./paths.mjs";

/** The socket a MOSS-mode `js` call's builtin attach listens on, when the host sets none. */
export function defaultBuiltinSocketPath({ env = process.env } = {}) {
  if (env.OPENSKY_BUILTIN_SOCKET) return env.OPENSKY_BUILTIN_SOCKET;
  return path.join(env.OPENSKY_HOME ?? path.join(env.HOME ?? "", ".opensky"), "run", "builtin.sock");
}

/** On Windows the filesystem path is no pipe name: the pipe is hashed from the same path string the
 *  core broker hashes, so both ends meet. */
export function builtinPipeName(socketPath) {
  let hash = 0x811c9dc5;
  for (const ch of String(socketPath).replaceAll("\\", "/")) {
    hash ^= ch.codePointAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `\\\\.\\pipe\\moss-opensky-builtin-${hash.toString(16).padStart(8, "0")}`;
}

export const BUILTIN_NOT_CONNECTED = "MOSS's built-in browser is not connected yet. It connects on its own; if this persists, restart MOSS.";

const MOD_BIT = { alt: 1, ctrl: 2, super: 4, shift: 8 };
const MOD_KEY = {
  ctrl: { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  alt: { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 },
  shift: { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
  super: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
};

/** The listening end of the builtin attach: the core broker (MOSS's browser service, in the daemon)
 *  connects in, and every tab call is one JSON-line request answered by it. Listening here, in the
 *  plugin's own data folder, needs no fence allowance beyond the folder itself. */
export class BuiltinClient {
  constructor(options = {}) {
    this.socketPath = options.socketPath ?? defaultBuiltinSocketPath();
    this.pipe = process.platform === "win32" || isPipePath(this.socketPath);
    this.listenPath = this.pipe && process.platform === "win32" ? builtinPipeName(this.socketPath) : this.socketPath;
    this.sessionOf = options.sessionOf ?? (() => null);
    this.server = null;
    this.socket = null;
    this.pending = new Map();
    this.releaseHandlers = new Set();
    this.closing = false;
    this.nextId = 1;
    this.buffer = "";
  }

  onRelease(handler) {
    this.releaseHandlers.add(handler);
    return () => this.releaseHandlers.delete(handler);
  }

  async listen() {
    if (this.server?.listening) return;
    if (!this.pipe) {
      const dir = path.dirname(this.socketPath);
      await mkdir(dir, { recursive: true });
      await chmod(dir, 0o700).catch(() => {});
      await rm(this.socketPath, { force: true });
    }
    this.server = net.createServer((socket) => this.#accept(socket));
    this.server.on("error", () => {});
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.listenPath, () => resolve());
    });
    if (!this.pipe) await chmod(this.socketPath, 0o600).catch(() => {});
  }

  async request(method, args = {}, options = {}) {
    const session = options.session ?? this.sessionOf();
    if (this.socket === null && !this.closing) {
      // The broker connects in on its own schedule; give it a brief chance, then say so plainly.
      const deadline = Date.now() + (options.connectWaitMs ?? 10_000);
      while (this.socket === null && !this.closing && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    if (this.socket === null || this.closing) {
      throw new SkyError("browser_disconnected", BUILTIN_NOT_CONNECTED);
    }
    const id = `b${this.nextId++}`;
    const timeoutMs = options.timeoutMs ?? 60_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SkyError("timeout", `${method} timed out`, { method }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.write(`${JSON.stringify({ id, method, session, ...args })}\n`);
    });
  }

  async close() {
    this.closing = true;
    this.socket?.destroy();
    this.socket = null;
    this.#releaseAll();
    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise((resolve) => server.close(() => resolve()));
    }
    if (!this.pipe) await rm(this.socketPath, { force: true }).catch(() => {});
  }

  #accept(socket) {
    this.socket?.destroy();
    this.socket = socket;
    this.buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      this.buffer += chunk;
      let at;
      while ((at = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, at).trim();
        this.buffer = this.buffer.slice(at + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id == null) continue;
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) pending.resolve(message.result ?? {});
        else pending.reject(new SkyError(message.error?.code ?? "driver_error", message.error?.message ?? "The built-in browser refused the request", message.error?.details));
      }
    });
    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = null;
        this.#releaseAll();
      }
    });
    socket.on("error", () => {});
  }

  #releaseAll() {
    for (const handler of this.releaseHandlers) {
      try { handler("disconnected"); } catch { /* a released browser is already gone */ }
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new SkyError("browser_disconnected", BUILTIN_NOT_CONNECTED));
    }
    this.pending.clear();
  }
}

/** The builtin browser as the runtime's other browsers look: `tabs.new/list`, and tabs with the
 *  documented verbs. Page reads run the same page helpers as the extension attach, over the broker. */
export class BuiltinBrowser {
  constructor(client, viewport = { width: 1280, height: 800 }) {
    this.name = "builtin";
    this.client = client;
    this.viewport = { ...viewport };
    this.disconnected = false;
    this.pages = [];
    // Act numbers are the browser's, never a tab's: they only ever rise in this process, so no act
    // is ever mistaken for an earlier one after a tab is closed and another opened.
    this.actSeq = 0;
    this.tabs = {
      new: (url) => this.#newTab(url),
      list: () => this.#list(),
    };
    this.stopRelease = client.onRelease(() => {
      this.disconnected = true;
      for (const tab of this.pages) tab.closed = true;
    });
  }

  documentation() {
    return "This browser is MOSS's built-in browser: tabs of the session's own in MOSS's browser panel, which the person can watch live and take over. It works at once, with no setup.";
  }

  assertConnected() {
    if (this.disconnected) throw new SkyError("browser_disconnected", "The built-in browser attach disconnected");
  }

  async close() {
    for (const tab of [...this.pages]) {
      if (!tab.closed) await tab.close().catch(() => {});
    }
    this.disconnected = true;
    this.stopRelease?.();
    await this.client.close();
  }

  async #newTab(url) {
    this.assertConnected();
    if (url !== undefined) assertPageUrl(url);
    const made = await this.client.request("create", { url });
    const tab = new BuiltinTab(this, made);
    this.pages.push(tab);
    return tab;
  }

  async #list() {
    this.assertConnected();
    const session = this.client.sessionOf?.() ?? null;
    const { tabs } = await this.client.request("list", {});
    for (const row of tabs ?? []) {
      if (!this.pages.some((tab) => tab.session === session && tab.id === String(row.id) && !tab.closed)) {
        this.pages.push(new BuiltinTab(this, { tab: row.id, url: row.url, title: row.title, viewport: this.viewport }));
      }
    }
    return this.pages.filter((tab) => tab.session === session && !tab.closed && (tabs ?? []).some((row) => String(row.id) === tab.id)).map((tab) => tab.info());
  }

  /** The wrapper for a broker tab this browser object did not open (after a reset or a restart
   *  of the attach process, the session's tabs are still there to come back to). */
  tabById(id) {
    const wanted = String(id);
    const session = this.client.sessionOf?.() ?? null;
    const known = this.pages.find((tab) => tab.session === session && tab.id === wanted && !tab.closed);
    if (known) return known;
    const tab = new BuiltinTab(this, { tab: wanted, url: "about:blank", title: "", viewport: this.viewport });
    this.pages.push(tab);
    return tab;
  }
}

class BuiltinTab {
  constructor(browser, made) {
    this.browser = browser;
    this.client = browser.client;
    this.session = this.client.sessionOf?.() ?? null;
    this.id = String(made.tab);
    this.urlCache = made.url ?? "about:blank";
    this.titleCache = made.title ?? "";
    this.viewport = made.viewport ?? browser.viewport;
    this.closed = false;
  }

  nextAct() {
    return ++this.browser.actSeq;
  }

  info() {
    return { url: this.urlCache, title: this.titleCache, closed: this.closed, tabKey: this.id };
  }

  #alive() {
    this.browser.assertConnected();
    if (this.closed) throw new SkyError("tab_closed", "This tab is closed");
  }

  #remember(result) {
    const facts = result?.tab ?? result;
    if (facts && typeof facts.url === "string") this.urlCache = facts.url;
    if (facts && typeof facts.title === "string") this.titleCache = facts.title;
    return result;
  }

  async goto(url) {
    this.#alive();
    assertPageUrl(url);
    this.#remember(await this.client.request("navigate", { tab: this.id, url }));
    return this.urlCache;
  }

  async url() {
    this.#alive();
    this.#remember(await this.client.request("facts", { tab: this.id }));
    return this.urlCache;
  }

  async title() {
    this.#alive();
    this.#remember(await this.client.request("facts", { tab: this.id }));
    return this.titleCache;
  }

  async back() { this.#alive(); this.#remember(await this.client.request("back", { tab: this.id })); }
  async forward() { this.#alive(); this.#remember(await this.client.request("forward", { tab: this.id })); }
  async reload() { this.#alive(); this.#remember(await this.client.request("reload", { tab: this.id })); }

  async content() {
    this.#alive();
    return this.#eval(`(${serializeDocument.toString()})()`);
  }

  async click(target) {
    this.#alive();
    const node = await this.#checkedClickNode(target);
    let point = target;
    if (target?.selector) {
      point = await this.#selectorPoint(target.selector);
      point = { ...point, button: target.button, clickCount: target.clickCount };
    } else if (target?.element_index != null) {
      if (!node) throw new SkyError("element_not_found", `No element_index ${target.element_index}`);
      point = { x: node.bounds.x + node.bounds.width / 2, y: node.bounds.y + node.bounds.height / 2, button: target.button, clickCount: target.clickCount };
    }
    await this.#clickAt(point.x, point.y, point.button ?? "left", point.clickCount ?? 1, this.nextAct());
  }

  async type(text, options = {}) {
    this.#alive();
    const act = this.nextAct();
    if (options.selector) {
      const verdict = await this.#eval(`(${setFieldBySelector.toString()})(${JSON.stringify(options.selector)},${JSON.stringify(String(text))},"set")`);
      if (verdict === "ok") return;
      if (verdict === "secure") throw new SkyError("not_allowed", SECURE_FIELD_MESSAGE);
      if (verdict === "file") throw new SkyError("not_allowed", FILE_CHOOSER_MESSAGE);
      const point = await this.#selectorPoint(options.selector);
      await this.#clickAt(point.x, point.y, "left", 1, act);
    }
    await this.#refuseSecureFocus();
    await this.#cdp("Input.insertText", { text: String(text) }, act);
  }

  async select(target, value) {
    this.#alive();
    const option = String(value ?? "");
    let verdict;
    if (target?.selector) {
      verdict = await this.#eval(`(${setFieldBySelector.toString()})(${JSON.stringify(target.selector)},${JSON.stringify(option)},"select")`);
    } else if (target?.element_index != null || typeof target === "number") {
      const index = typeof target === "number" ? target : target.element_index;
      const node = (await this.#nodes(index)).find((item) => item.index === index);
      if (!node) throw new SkyError("element_not_found", `No element_index ${index}`);
      verdict = await this.#eval(`(${setFieldAtPoint.toString()})(${node.bounds.x + node.bounds.width / 2},${node.bounds.y + node.bounds.height / 2},${JSON.stringify(option)},"select")`);
    } else {
      throw new SkyError("invalid_argument", "select names a drop-down by selector or snapshot element number, like select({ selector: \"#country\" }, \"Canada\")");
    }
    if (verdict === "ok") return;
    if (verdict === "secure") throw new SkyError("not_allowed", SECURE_FIELD_MESSAGE);
    if (verdict === "missing") throw new SkyError("element_not_found", "No element matches that selector");
    if (verdict === "missing-option") throw new SkyError("element_not_found", `No option ${JSON.stringify(option)} in that drop-down.`);
    throw new SkyError("not_allowed", "That isn't a drop-down that can be chosen in here; pass the drop-down's selector or snapshot element number.");
  }

  // The checked node also supplies the point. Never resolve a number twice or reuse a previous snapshot.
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
      if (node?.inputType === "file") throw new SkyError("not_allowed", FILE_CHOOSER_MESSAGE);
      if (node?.picker) throw new SkyError("not_allowed", PICKER_MESSAGE);
      return node;
    }
  }

  async press(key) {
    this.#alive();
    await this.#refuseSecureFocus();
    const act = this.nextAct();
    const parts = splitCombo(normalizeKeySpec(key));
    const mods = parts.filter((part) => MOD_KEY[part]);
    const keys = parts.filter((part) => !MOD_KEY[part]);
    let modifiers = 0;
    for (const mod of mods) {
      await this.#key("keyDown", MOD_KEY[mod], modifiers, false, act);
      modifiers |= MOD_BIT[mod];
    }
    const shift = mods.includes("shift");
    for (const name of keys) {
      const info = keyInfo(name, { shift });
      await this.#key("keyDown", info, modifiers, true, act);
      await this.#key("keyUp", info, modifiers, false, act);
    }
    for (const mod of [...mods].reverse()) {
      modifiers &= ~MOD_BIT[mod];
      await this.#key("keyUp", MOD_KEY[mod], modifiers, false, act);
    }
  }

  async scroll(options = {}) {
    this.#alive();
    const x = options.x ?? this.viewport.width / 2;
    const y = options.y ?? this.viewport.height / 2;
    const delta = deltas(options);
    await this.#cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.#cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: delta.x, deltaY: delta.y });
  }

  async screenshot() {
    this.#alive();
    const shot = await this.client.request("screenshot", { tab: this.id });
    const bytes = shot.data ? Buffer.from(shot.data, "base64") : new Uint8Array(shot.bytes ?? []);
    return { bytes, width: shot.width, height: shot.height, mimeType: shot.mimeType ?? "image/png" };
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
    await this.client.request("close", { tab: this.id }, { session: this.session });
  }

  async #eval(expression) {
    const result = await this.client.request("eval", { tab: this.id, expression });
    this.#remember(result);
    return result?.value;
  }

  async #cdp(method, params, act) {
    const result = await this.client.request("cdp", { tab: this.id, cdpMethod: method, params, ...(act !== undefined ? { act } : {}) });
    this.#remember(result);
    return result;
  }

  async #selectorPoint(selector) {
    const point = await this.#eval(`(${selectorPoint.toString()})(${JSON.stringify(selector)})`);
    if (!point) throw new SkyError("element_not_found", `No element matches ${selector}`);
    return point;
  }

  async #nodes(index) {
    if (index !== undefined && !Number.isInteger(index)) return [];
    return await this.#eval(`(${collectNodes.toString()})(${index ?? ""})`) ?? [];
  }

  async #refuseSecureFocus() {
    const verdict = await this.#eval(`(${focusedSecureField.toString()})()`);
    if (verdict === "secure") throw new SkyError("not_allowed", SECURE_FIELD_MESSAGE);
    if (verdict === "frame") throw new SkyError("not_allowed", FRAME_FOCUS_MESSAGE);
  }

  async #clickAt(x, y, button, clickCount, act) {
    const name = mapButton(button);
    await this.#cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, act);
    await this.#cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: name, clickCount, buttons: buttonBit(name) }, act);
    await this.#cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: name, clickCount, buttons: 0 }, act);
  }

  async #key(type, info, modifiers, includeText, act) {
    const params = { type, key: info.key, code: info.code, windowsVirtualKeyCode: info.windowsVirtualKeyCode, modifiers };
    if (includeText && info.text) params.text = info.text;
    await this.#cdp("Input.dispatchKeyEvent", params, act);
  }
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
  if (direction === "d" || direction === "down") return { x: 0, y: pixels };
  if (direction === "left" || direction === "l") return { x: -pixels, y: 0 };
  if (direction === "r" || direction === "right") return { x: pixels, y: 0 };
  throw new SkyError("invalid_argument", `Unknown scroll direction ${direction}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
