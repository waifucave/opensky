import { SkyError } from "../errors.mjs";
import { collectNodes, fieldFactsBySelector, focusedSecureField, serializeDocument, setFieldAtPoint, setFieldBySelector } from "./page-dom.mjs";
import { pngSize } from "../png.mjs";
import { toPlaywrightCombo } from "../keys.mjs";
import { ExtensionClient } from "./extension-client.mjs";
import { ExtensionBrowser, FILE_CHOOSER_MESSAGE, FRAME_FOCUS_MESSAGE, PICKER_MESSAGE, SECURE_FIELD_MESSAGE } from "./extension-session.mjs";
import { LISTENER_RETRY_CAP_MS } from "./native-host.mjs";

/** Covers one full host retry gap, then the extension hello. */
export const EXTENSION_CONNECT_TIMEOUT_MS = LISTENER_RETRY_CAP_MS + 8_000;

const NAMES = ["chromium", "firefox", "webkit", "chrome", "edge", "extension"];

const DOCS = {
  "bootstrap-troubleshooting": [
    "opensky starts a local Playwright browser: chromium (the default), firefox or webkit, or Chrome or Edge as chrome and edge.",
    "An explicit browser name never falls back to a different browser.",
    "extension drives the user's Chromium browser through Winter for Chrome.",
    "Install the host with `opensky browser-host install`, then turn on “Let opensky use this browser too” in the Winter popup.",
    "Installing the host does not grant access. opensky only drives tabs it opened.",
  ].join("\n"),
  "chrome-troubleshooting": [
    "chrome uses Playwright's Chrome channel.",
    "If that channel is not installed, the call fails. It does not switch to bundled Chromium.",
    "A disconnected browser invalidates its tabs. Closing one tab does not.",
  ].join("\n"),
  api: [
    "tabs.new() opens a tab.",
    "tab.goto(url), tab.url(), tab.title(), tab.content(), tab.close().",
    "tab.click({ selector }) or tab.click({ x, y, button, clickCount }).",
    "tab.type(text), tab.press(key), tab.scroll({ deltaX, deltaY }).",
    "tab.screenshot() returns a PNG at the declared viewport size.",
    "tab.snapshot() returns indexed accessibility-style text.",
    "tab.playwright is the Playwright page.",
    "tab.wait({ ms }) or tab.wait({ selector }).",
  ].join("\n"),
};

export async function setupBrowserRuntime(options = {}) {
  return { agent: new Agent(options) };
}

class Agent {
  constructor(options) {
    // Its own file, loaded on first use: a host that ships only the extension attach (MOSS) leaves it and Playwright out.
    this.launch = options.launch ?? (async (spec) => (await import("./playwright-launch.mjs")).defaultLaunch(spec));
    this.viewport = options.viewport ?? { width: 1280, height: 720 };
    this.deviceScaleFactor = options.deviceScaleFactor ?? 1;
    this.extensionClient = options.extensionClient ?? null;
    this.extensionInjected = Boolean(options.extensionClient);
    this.extensionTimeoutMs = options.extensionTimeoutMs;
    this.extensionSocketPath = options.extensionSocketPath;
    this.extensionDev = options.extensionDev;
    this.extensionHome = options.extensionHome;
    this.extensionBrowser = null;
    this.extensionOpen = null;
    this.wiredClients = new WeakSet();
    this.documentation = {
      get: (name) => {
        const text = DOCS[name];
        if (!text) throw new SkyError("unknown_document", `No document named ${name}`);
        return text;
      },
    };
    this.browsers = {
      get: (name) => this.#open(name),
      getForUrl: async (url) => {
        if (!url) throw new SkyError("missing_argument", "getForUrl requires a url");
        const browser = await this.#open("chromium");
        browser.requestedUrl = url;
        return browser;
      },
      getDefault: async () => this.#open("chromium"),
    };
  }

  async #open(name) {
    if (!NAMES.includes(name)) throw new SkyError("unknown_browser", `Unknown browser ${name}`);
    if (name === "extension") return this.#openExtension();
    const spec = specFor(name);
    let launched;
    try {
      launched = await this.launch({
        ...spec,
        viewport: this.viewport,
        deviceScaleFactor: this.deviceScaleFactor,
      });
    } catch (error) {
      throw new SkyError(
        "browser_unavailable",
        `${name} did not launch${spec.channel ? ` (channel ${spec.channel})` : ""}: ${error instanceof Error ? error.message : error}`,
      );
    }
    return new BrowserSession(name, launched, this.viewport);
  }

  async #openExtension() {
    if (this.extensionBrowser && !this.extensionBrowser.disconnected) return this.extensionBrowser;
    if (!this.extensionOpen) {
      this.extensionOpen = this.#startExtension().catch((error) => {
        this.extensionOpen = null;
        throw error;
      });
    }
    return this.extensionOpen;
  }

  async #startExtension() {
    const timeoutMs = this.extensionTimeoutMs ?? EXTENSION_CONNECT_TIMEOUT_MS;
    if (!this.extensionInjected && (!this.extensionClient || this.extensionClient.closing)) {
      this.extensionClient = new ExtensionClient({
        socketPath: this.extensionSocketPath,
        dev: this.extensionDev,
        home: this.extensionHome,
      });
    }
    const client = this.extensionClient;
    if (!this.wiredClients.has(client)) {
      this.wiredClients.add(client);
      client.onRelease(() => {
        this.extensionOpen = null;
      });
    }
    try {
      if (!this.extensionInjected) await client.listen();
      await client.waitForHello(timeoutMs);
    } catch (error) {
      if (!this.extensionInjected && !client.hello) await client.close().catch(() => {});
      throw error;
    }
    this.extensionBrowser = new ExtensionBrowser(client, this.viewport);
    return this.extensionBrowser;
  }
}

function specFor(name) {
  if (name === "firefox") return { engine: "firefox", name };
  if (name === "webkit") return { engine: "webkit", name };
  if (name === "chrome") return { engine: "chromium", channel: "chrome", name };
  if (name === "edge") return { engine: "chromium", channel: "msedge", name };
  return { engine: "chromium", name };
}

class BrowserSession {
  constructor(name, launched, viewport) {
    this.name = name;
    this.viewport = viewport;
    this.disconnected = false;
    this.playwright = launched.browser;
    this.context = launched.context;
    this.tabs = {
      new: () => this.#newTab(),
      list: () => this.pages.map((tab) => tab.info()),
    };
    this.pages = [];
    launched.browser.on?.("disconnected", () => {
      this.disconnected = true;
    });
  }

  documentation() {
    return DOCS.api;
  }

  async #newTab() {
    this.assertConnected();
    const page = await this.context.newPage();
    const tab = new Tab(this, page);
    this.pages.push(tab);
    return tab;
  }

  assertConnected() {
    if (this.disconnected) throw new SkyError("browser_disconnected", `${this.name} is disconnected`);
  }

  async close() {
    await this.playwright.close?.();
    this.disconnected = true;
  }
}

class Tab {
  constructor(browser, page) {
    this.browser = browser;
    this.playwright = page;
    this.closed = false;
  }

  info() {
    return { url: this.playwright.url(), closed: this.closed };
  }

  #alive() {
    this.browser.assertConnected();
    if (this.closed) throw new SkyError("tab_closed", "This tab is closed");
  }

  async goto(url) {
    this.#alive();
    await this.playwright.goto(url);
    return this.url();
  }

  url() {
    this.#alive();
    return this.playwright.url();
  }

  async title() {
    this.#alive();
    return this.playwright.title();
  }

  async content() {
    this.#alive();
    return this.playwright.evaluate(serializeDocument);
  }

  async click(target) {
    this.#alive();
    await this.#refusePicker(target);
    if (target?.selector) {
      await this.playwright.click(target.selector, {
        button: mapButton(target.button ?? "left"),
        clickCount: target.clickCount ?? 1,
      });
      return;
    }
    if (target?.element_index != null) {
      const nodes = await this.#nodes();
      const node = nodes.find((item) => item.index === target.element_index);
      if (!node) throw new SkyError("element_not_found", `No element_index ${target.element_index}`);
      target = {
        x: node.bounds.x + node.bounds.width / 2,
        y: node.bounds.y + node.bounds.height / 2,
        button: target.button,
        clickCount: target.clickCount,
      };
    }
    await this.playwright.mouse.click(target.x, target.y, {
      button: mapButton(target.button ?? "left"),
      clickCount: target.clickCount ?? 1,
    });
  }

  async type(text, options = {}) {
    this.#alive();
    if (options.selector) {
      const verdict = await this.playwright.evaluate(setFieldBySelector, [options.selector, String(text), "set"]);
      if (verdict === "ok") return;
      if (verdict === "secure") throw new SkyError("not_allowed", SECURE_FIELD_MESSAGE);
      if (verdict === "file") throw new SkyError("not_allowed", FILE_CHOOSER_MESSAGE);
      await this.playwright.click(options.selector);
    }
    await this.#refuseSecureFocus();
    await this.playwright.keyboard.type(String(text));
  }

  async select(target, value) {
    this.#alive();
    const option = String(value ?? "");
    let verdict;
    if (target?.selector) {
      verdict = await this.playwright.evaluate(setFieldBySelector, [target.selector, option, "select"]);
    } else if (target?.element_index != null || typeof target === "number") {
      const index = typeof target === "number" ? target : target.element_index;
      const nodes = await this.#nodes();
      const node = nodes.find((item) => item.index === index);
      if (!node) throw new SkyError("element_not_found", `No element_index ${index}`);
      verdict = await this.playwright.evaluate(setFieldAtPoint, [node.bounds.x + node.bounds.width / 2, node.bounds.y + node.bounds.height / 2, option, "select"]);
    } else {
      throw new SkyError("invalid_argument", "select names a drop-down by selector or snapshot element number, like select({ selector: \"#country\" }, \"Canada\")");
    }
    if (verdict === "ok") return;
    if (verdict === "secure") throw new SkyError("not_allowed", SECURE_FIELD_MESSAGE);
    if (verdict === "missing") throw new SkyError("element_not_found", "No element matches that selector");
    if (verdict === "missing-option") throw new SkyError("element_not_found", `No option ${JSON.stringify(option)} in that drop-down.`);
    throw new SkyError("not_allowed", "That isn't a drop-down OpenSky can choose in; pass the drop-down's selector or snapshot element number.");
  }

  async #refusePicker(target) {
    if (target?.selector) {
      const facts = await this.playwright.evaluate(fieldFactsBySelector, target.selector).catch(() => null);
      if (facts?.file) throw new SkyError("not_allowed", FILE_CHOOSER_MESSAGE);
      if (facts?.picker) throw new SkyError("not_allowed", PICKER_MESSAGE);
      return;
    }
    if (target?.element_index != null || typeof target === "number") {
      const index = typeof target === "number" ? target : target.element_index;
      const node = (await this.#nodes()).find((item) => item.index === index);
      if (node?.inputType === "file") throw new SkyError("not_allowed", FILE_CHOOSER_MESSAGE);
      if (node?.picker) throw new SkyError("not_allowed", PICKER_MESSAGE);
    }
  }

  async press(key) {
    this.#alive();
    await this.#refuseSecureFocus();
    await this.playwright.keyboard.press(toPlaywrightCombo(key));
  }

  async #refuseSecureFocus() {
    const verdict = await this.playwright.evaluate(focusedSecureField);
    if (verdict === "secure") throw new SkyError("not_allowed", SECURE_FIELD_MESSAGE);
    if (verdict === "frame") throw new SkyError("not_allowed", FRAME_FOCUS_MESSAGE);
  }

  async scroll(options = {}) {
    this.#alive();
    if (options.x != null) await this.playwright.mouse.move(options.x, options.y ?? 0);
    const delta = deltas(options);
    await this.playwright.mouse.wheel(delta.x, delta.y);
  }

  async screenshot() {
    this.#alive();
    const bytes = await this.playwright.screenshot({ type: "png", scale: "css" });
    const size = pngSize(bytes);
    if (size.width !== this.browser.viewport.width || size.height !== this.browser.viewport.height) {
      throw new SkyError(
        "screenshot_size",
        `Screenshot is ${size.width}x${size.height}, viewport is ${this.browser.viewport.width}x${this.browser.viewport.height}`,
      );
    }
    return { bytes, ...size, mimeType: "image/png" };
  }

  async snapshot() {
    this.#alive();
    const nodes = await this.#nodes();
    const lines = nodes.map((node) => {
      const pad = "  ".repeat(node.depth);
      return `${pad}[${node.index}] ${node.role} ${JSON.stringify(node.name)} bounds=${node.bounds.x},${node.bounds.y},${node.bounds.width},${node.bounds.height}`;
    });
    return lines.join("\n");
  }

  async wait(options = {}) {
    this.#alive();
    if (options.selector) await this.playwright.waitForSelector(options.selector);
    if (options.ms) await this.playwright.waitForTimeout(options.ms);
  }

  async close() {
    this.#alive();
    this.closed = true;
    await this.playwright.close();
  }

  async #nodes() {
    return this.playwright.evaluate(collectNodes);
  }
}

function mapButton(button) {
  if (button === "wheel" || button === "middle" || button === "m") return "middle";
  if (button === "right" || button === "r") return "right";
  if (button === "left" || button === "l") return "left";
  throw new SkyError("unsupported_button", `${button} is not a Playwright mouse button`);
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
