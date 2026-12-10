import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SkyError } from "../errors.mjs";
import { toMacCombo } from "../keys.mjs";
import { DriverClient, SocketClient } from "./driver-client.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const binaryPath = path.join(repoRoot, "drivers/macos/opensky-sky-driver");
const bundleBinaryPath = path.join(repoRoot, "build/OpenSky Helper.app/Contents/MacOS/opensky-helper");

export function macosDriverPath() {
  return binaryPath;
}

export function macosHelperAppPath() {
  return path.join(repoRoot, "build/OpenSky Helper.app");
}

// Socket when OPENSKY_HELPER_SOCKET (or options.socket) is set; otherwise a stdio child,
// preferring the helper app's binary over the old bare binary.
export function createMacosClient(options = {}) {
  const env = options.env ?? process.env;
  const socketPath = options.socket ?? env.OPENSKY_HELPER_SOCKET;
  if (socketPath) {
    return new SocketClient({
      socketPath,
      appPath: options.app ?? env.OPENSKY_HELPER_APP ?? null,
      dataDir: options.dataDir ?? env.OPENSKY_HELPER_DATA ?? null,
      launcher: options.launcher,
      connect: options.connect,
      launchWaitMs: options.launchWaitMs,
      retryMs: options.retryMs,
    });
  }
  const exists = options.exists ?? existsSync;
  const binary = options.binary ?? [bundleBinaryPath, binaryPath].find((candidate) => exists(candidate));
  if (!binary || (options.binary && !exists(binary))) {
    throw new SkyError(
      "driver_missing",
      `The macOS helper is not built (looked for ${bundleBinaryPath}). Run npm run build:helper on a Mac.`,
    );
  }
  return new DriverClient(binary, []);
}

export function createMacosBackend(options = {}) {
  const client = createMacosClient(options);
  // Measurement only: see onReply in driver-client.mjs.
  if (typeof options.onReply === "function") client.onReply = options.onReply;
  return {
    platform: "macos",
    async close() {
      await client.close();
    },
    async doctor() {
      return client.request("ping", { prompt: false });
    },
    async permissions(prompt = true) {
      return client.request("ping", { prompt });
    },
    async listApps(options = {}) {
      const result = await client.request("list_apps", { runningOnly: options.all !== true });
      return result.apps;
    },
    async setOverlay(active) {
      return client.request("overlay", { active: Boolean(active) });
    },
    async ensureApp(query) {
      const result = await client.request("ensure_app", { query });
      return result.app;
    },
    async appTerminated(app) {
      const result = await client.request("app_terminated", {
        pid: app?.pid,
        query: app?.displayName || app?.id || "",
      });
      return result.terminated === true;
    },
    async lookupRunning(query) {
      const result = await client.request("lookup_running", { query });
      return result.app || null;
    },
    async tree(app, options = {}) {
      const result = await client.request("tree", {
        query: app.id,
        stage: options.stage === true,
        warm: options.warm === true,
        tail: options.tail ?? "",
      });
      return result.snapshot;
    },
    async restoreMinimized(app, options = {}) {
      return client.request("unminimize", {
        query: app.id,
        settle: options.settle !== false,
        early: options.early === true,
        tail: options.tail ?? "",
      });
    },
    async settleRestored(app) {
      return client.request("settle_window", { query: app.id });
    },
    async screenshot({ app, path: file, restore = true }) {
      return client.request("screenshot", {
        query: app.id,
        path: file,
        restore,
      }, 20000);
    },
    async click({ app, x, y, button, count, key, duration, elementIndex, accessibilityOnly }) {
      return client.request("click", {
        query: app.id,
        x,
        y,
        button,
        count,
        elementIndex,
        accessibilityOnly: accessibilityOnly === true,
        combo: key ? toMacCombo(key) : undefined,
        duration,
      });
    },
    async drag({ app, fromX, fromY, toX, toY }) {
      return client.request("drag", { query: app.id, fromX, fromY, toX, toY });
    },
    async scroll({ app, x, y, direction, clicks, pages, elementIndex }) {
      return client.request("scroll", { query: app.id, x, y, direction, clicks, pages, elementIndex });
    },
    async typeText({ app, text }) {
      return client.request("type_text", { query: app.id, text });
    },
    async pressKey({ app, key, duration }) {
      return client.request("press_key", { query: app.id, combo: toMacCombo(key), duration });
    },
    async setValue({ app, elementIndex, value }) {
      return client.request("set_value", { query: app.id, elementIndex, value });
    },
    async selectText(args) {
      return client.request("select_text", {
        query: args.app.id,
        elementIndex: args.elementIndex,
        text: args.text,
        prefix: args.prefix,
        suffix: args.suffix,
        selectionType: args.selectionType,
      });
    },
    async secondary({ app, elementIndex, action }) {
      return client.request("secondary", { query: app.id, elementIndex, action });
    },
    async clipboardGet() {
      return client.request("clipboard_get");
    },
    async clipboardSet(data) {
      return client.request("clipboard_set", data);
    },
    async isLoading(appId) {
      const result = await client.request("is_loading", { query: appId });
      return Boolean(result.loading);
    },
    async releaseKeys() {
      return client.request("release_keys");
    },
    async cursor() {
      return client.request("cursor");
    },
  };
}
