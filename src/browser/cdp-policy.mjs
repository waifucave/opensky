import { SkyError } from "../errors.mjs";

/** How the extension begins the title of a group of ours: "OpenSky · " since its 1.3.0, all lower case before. */
export const GROUP_PREFIX = "OpenSky · ";

/** Methods the opensky client may send. Everything else is refused locally. */
export const ALLOWED_METHODS = new Set([
  "ping",
  "tabs.list",
  "tabs.create",
  "tabs.close",
  "tabs.mute",
  "tabs.keep",
  "group.update",
  "debugger.attach",
  "debugger.detach",
  "cdp.send",
  "cdp.subscribe",
  "overlay",
]);

export const CDP_METHODS = new Set([
  "Runtime.enable",
  "Runtime.evaluate",
  "Page.enable",
  "Page.getFrameTree",
  "Page.createIsolatedWorld",
  "Page.navigate",
  "Page.reload",
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "Page.handleJavaScriptDialog",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
]);

export const CDP_EVENTS = [
  "Page.loadEventFired",
  "Page.frameNavigated",
  "Page.lifecycleEvent",
  "Page.domContentEventFired",
  "Page.javascriptDialogOpening",
  "Runtime.executionContextCreated",
  "Runtime.executionContextsCleared",
  "Inspector.detached",
];

const CDP_EVENT_SET = new Set(CDP_EVENTS);

export function assertPageUrl(url) {
  if (url === "about:blank") return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new SkyError("invalid_argument", `Unsupported page URL ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SkyError("invalid_argument", "Page navigation only allows http, https, or about:blank");
  }
}

export function assertOpenskyMethod(method, params) {
  if (!ALLOWED_METHODS.has(method)) {
    throw new SkyError("not_allowed", `${method} is not available to the opensky browser client`, { method });
  }
  if (method === "tabs.keep" && params?.group != null) {
    throw new SkyError("not_allowed", "tabs.keep with a group is not available to the opensky browser client", { method });
  }
  if (method === "cdp.send") assertCdpSend(params);
  if (method === "cdp.subscribe") assertCdpSubscribe(params);
}

export function assertCdpSend(params) {
  const method = params?.method;
  if (!CDP_METHODS.has(method)) {
    throw new SkyError("not_allowed", `${method ?? "unknown"} is not an allowed CDP method`, { method });
  }
  const inner = params.params ?? {};
  if (method === "Runtime.evaluate") {
    if (inner.contextId == null && inner.uniqueContextId == null) {
      throw new SkyError("not_allowed", "Page script runs only in the winter isolated world");
    }
  }
  if (method === "Page.createIsolatedWorld") {
    if (inner.worldName !== "winter" || inner.grantUniversalAccess || inner.grantUniveralAccess) {
      throw new SkyError("not_allowed", "Isolated worlds must be named winter and must not grant universal access");
    }
  }
  if (method === "Page.navigate") assertPageUrl(inner.url);
  if (method === "Page.reload" && inner.scriptToEvaluateOnLoad != null) {
    throw new SkyError("not_allowed", "Page.reload must not run main-world script");
  }
}

export function assertCdpSubscribe(params) {
  const events = params?.events ?? [];
  for (const event of events) {
    if (!CDP_EVENT_SET.has(event)) {
      throw new SkyError("not_allowed", `${event} is not an allowed CDP event`, { event });
    }
  }
}

export function timeoutFor(method, params) {
  if (method === "cdp.send" && params?.method === "Page.captureScreenshot") return 20_000;
  if (method === "cdp.send") return 15_000;
  if (method === "tabs.create" || method === "debugger.attach") return 20_000;
  return 10_000;
}

export function isOpenskyGroup(group) {
  return group == null || [GROUP_PREFIX, GROUP_PREFIX.toLowerCase()].some((prefix) => String(group).startsWith(prefix.trimEnd()));
}
