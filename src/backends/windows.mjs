import path from "node:path";
import { fileURLToPath } from "node:url";
import { toWindowsCombo } from "../keys.mjs";
import { DriverClient } from "./driver-client.mjs";

const driverPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../drivers/windows/driver.ps1",
);

export function createWindowsBackend() {
  const client = new DriverClient("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", driverPath]);
  return {
    platform: "windows",
    async close() {
      await client.close();
    },
    async doctor() {
      return client.request("ping");
    },
    async listApps() {
      const result = await client.request("list_apps");
      return result.apps;
    },
    async ensureApp(query) {
      const result = await client.request("ensure_app", { query });
      return result.app;
    },
    async tree(app) {
      const result = await client.request("tree", { query: app.id });
      return result.snapshot;
    },
    async screenshot({ app, path: file }) {
      return client.request("screenshot", { query: app.id, path: file }, 20000);
    },
    async click({ app, x, y, button, count, key, duration }) {
      return client.request("click", {
        query: app.id,
        x,
        y,
        button,
        count,
        combo: key ? toWindowsCombo(key) : undefined,
        duration,
      });
    },
    async drag({ app, fromX, fromY, toX, toY }) {
      return client.request("drag", { query: app.id, fromX, fromY, toX, toY });
    },
    async scroll({ app, x, y, direction, clicks, pages }) {
      return client.request("scroll", { query: app.id, x, y, direction, clicks, pages });
    },
    async typeText({ app, text }) {
      return client.request("type_text", { query: app.id, text });
    },
    async pressKey({ app, key, duration }) {
      return client.request("press_key", { query: app.id, combo: toWindowsCombo(key), duration });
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
