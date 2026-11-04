import { appendFileSync, existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SkyError } from "./errors.mjs";
import { durationSeconds, normalizeKeySpec, toMacCombo, toXdotoolCombo } from "./keys.mjs";
import { evaluateConfirmation } from "./policy.mjs";
import { fitCaptureError } from "./capture-error.mjs";
import { htmlToPlain, markdownToHtml, markdownToPlain, preserveEdgeSpaces } from "./rich-text.mjs";
import { isOmittedNonRunning, orderListedApps } from "./listed-apps.mjs";
import { assignStableIds, canonicalAction, diffTrees, findNode, formatTree, humanRole } from "./tree.mjs";

function traceJs(event) {
  if (process.env.OPENSKY_TRACE !== "1" && !process.env.OPENSKY_TRACE_FILE) return;
  const line = `opensky trace t=js wall=${(Date.now() / 1000).toFixed(3)} ${event}\n`;
  if (process.env.OPENSKY_TRACE === "1") process.stderr.write(line);
  const file = process.env.OPENSKY_TRACE_FILE;
  if (file) {
    try { appendFileSync(file, line); } catch { /* the driver trace is the one that must survive */ }
  }
}

function screenshotStamp(ms) {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  let hours = date.getHours();
  const suffix = hours >= 12 ? "PM" : "AM";
  hours = hours % 12 || 12;
  const minute = String(date.getMinutes()).padStart(2, "0");
  const second = String(date.getSeconds()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day} at ${hours}.${minute}.${second} ${suffix}`;
}

const BUTTONS = new Set(["left", "right", "middle", "l", "r", "m"]);
const HIDDEN_APPS = new Set([
  "com.apple.loginwindow",
  "com.apple.WindowManager",
  "com.apple.dock",
  "com.apple.controlcenter",
  "com.apple.notificationcenterui",
  "com.apple.SystemUIServer",
]);
const SETTLE_CAP_MS = 400;
const SETTLE_POLL_MS = 50;
const DIRECTIONS = new Map([
  ["up", "up"], ["u", "up"],
  ["down", "down"], ["d", "down"],
  ["left", "left"], ["l", "left"],
  ["right", "right"], ["r", "right"],
]);

function required(value, name) {
  if (value == null || value === "") throw new SkyError("missing_argument", `${name} is required`);
  return value;
}

function menuRole(role) {
  return /menu/i.test(String(role ?? ""));
}

export class Sky {
  constructor(backend, options = {}) {
    this.backend = backend;
    this.target = backend.platform === "macos" ? "mac" : backend.platform;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.policyHook = options.policyHook ?? null;
    this.preapproved = options.preapproved ?? [];
    // Tests pin a directory. The default follows the reference layout: the first
    // screenshot of a cell sits directly in the service directory (15-returns has
    // no `<n>/`), and a later screenshot in that same cell uses `/2/`, `/3/`, …
    // (12-notvisible's second capture). The counter resets at each cell.
    this.fixedShotDir = options.shotDir ?? null;
    this.captureRoot = options.captureRoot ?? path.join(tmpdir(), "com.opensky.cua");
    this.captureOrdinal = 0;
    this.usage = new Map();
    this.trees = new Map();
    this.idTables = new Map();
    this.previousTextRead = new Map();
    this.captureFailures = 0;
    this.forceScreenshotError = options.forceScreenshotError ?? null;
    this.lastActionAt = new Map();
    this.clickedFocus = new Map();
    this.clipboardDirty = null;
    this.heldKeys = [];
    this.turnEvents = [];
  }

  setPolicyHook(hook) {
    this.policyHook = hook;
  }

  resetCaptureOrdinal() {
    this.captureOrdinal = 0;
  }

  #captureDir(options = {}) {
    if (this.fixedShotDir) return this.fixedShotDir;
    // getScreenshot does not consume the ordinal. 12-notvisible's get_app_state
    // is /2/ because only the later captures are counted; 15-returns is the first.
    if (options.count === false) {
      const next = this.captureOrdinal + 1;
      if (next <= 1) return this.captureRoot;
      return path.join(this.captureRoot, String(next));
    }
    this.captureOrdinal += 1;
    if (this.captureOrdinal <= 1) return this.captureRoot;
    return path.join(this.captureRoot, String(this.captureOrdinal));
  }

  resetSession() {
    this.trees.clear();
    this.idTables.clear();
    this.previousTextRead.clear();
    this.lastActionAt.clear();
    this.clickedFocus?.clear();
    this.clipboardDirty = null;
    this.heldKeys = [];
  }

  remembersApp(query) {
    const cached = this.resolvedApp;
    if (!cached) return null;
    const needle = String(query ?? "");
    const folded = needle.toLowerCase();
    if (cached.id === needle || cached.path === needle || String(cached.displayName ?? "").toLowerCase() === folded) return cached;
    return null;
  }

  // The name cache is a snapshot. After quit it still says isRunning, so ask the driver
  // (or honor isTerminated) before reuse. A dead entry is dropped and the lookup continues.
  async forgetIfQuit(query) {
    const cached = this.remembersApp(query);
    if (!cached) return null;
    let terminated = cached.isTerminated === true || cached.isRunning === false;
    if (!terminated && typeof this.backend.appTerminated === "function") {
      terminated = await this.backend.appTerminated(cached);
    }
    if (terminated) {
      this.resolvedApp = null;
      return null;
    }
    return cached;
  }

  beginUnpark(query, options = {}) {
    if (this.backend.platform !== "macos" || typeof this.backend.restoreMinimized !== "function") return null;
    traceJs("getAppStart");
    const pending = this.backend.restoreMinimized({ id: String(query ?? "") }, {
      settle: false,
      early: options.early === true,
    });
    pending.catch(() => {});
    return pending;
  }

  async lookupApp(query, options = {}) {
    if (options.allowCache) {
      const cached = await this.forgetIfQuit(query);
      if (cached) return cached;
    }
    if (typeof this.backend.lookupRunning === "function") {
      const live = await this.backend.lookupRunning(query);
      if (live?.id) {
        this.resolvedApp = live;
        return live;
      }
    }
    if (!options.allowCache) await this.forgetIfQuit(query);
    const apps = await this.backend.listApps?.({ all: true }) ?? [];
    const needle = String(query ?? "");
    const folded = needle.toLowerCase();
    const found = apps.find((app) => app.id === needle || app.path === needle || String(app.displayName ?? "").toLowerCase() === folded);
    if (found) {
      this.resolvedApp = found;
      return found;
    }
    if (needle.startsWith("/") || /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(needle)) {
      return { id: needle, displayName: needle, path: needle.startsWith("/") ? needle : "", isRunning: false };
    }
    return null;
  }

  async setOverlay(active) {
    this.overlay = { active: Boolean(active), cursor: Boolean(active), border: Boolean(active), pill: Boolean(active) };
    await this.backend.setOverlay?.(Boolean(active));
  }

  async list_apps() {
    const apps = await this.backend.listApps({ all: true });
    const listed = apps
      .filter((app) => !HIDDEN_APPS.has(app.id))
      .map((app) => {
        const usage = this.usage.get(app.id) ?? {};
        const sessionCount = usage.useCount ?? 0;
        const driverCount = app.useCount == null ? null : Number(app.useCount);
        const useCount = driverCount == null && !sessionCount ? null : Math.max(driverCount ?? 0, sessionCount);
        return {
          id: app.id,
          displayName: app.displayName,
          path: app.path,
          isRunning: Boolean(app.isRunning),
          lastUsedDate: cocoaDay(usage.lastUsedDate ?? app.lastUsedDate),
          useCount,
        };
      });
    return orderListedApps(listed.filter((app) => !isOmittedNonRunning(app)));
  }

  async get_app_state(args) {
    const query = required(args?.app, "app");
    const capture = args?.capture !== false;
    const macos = this.backend.platform === "macos" && this.backend.restoreMinimized;
    // A state read with capture:false (getApp / getAXState) walks the tree, then unparks.
    // The walk is recorded before any capture stream, so a minimized getAXState keeps the
    // focus line it had. Switch-park getApp and a minimized getAXState then open the stream
    // and, after the unpark, wait for a frame that shows the window has moved.
    // Front-app getApp still warms after the unpark. Plain get_app_state does not unpark.
    const restoreTail = args?.capture === false ? (args?.hold === true ? "auto" : "list") : "";
    let app = this.remembersApp(query);
    if (!app || app.isRunning === false) {
      app = await this.backend.ensureApp(query, { background: true });
    }
    this.resolvedApp = app;
    this.lastResolvedAppId = app.id;
    this.touchAppId = app.id;
    await this.#settle(app.id);
    // Only this restoring read omits the focus line, and only when AXMain was false
    // before the restore. A later getAXState keeps the line. getScreenshot does not
    // stamp a flag onto that later read.
    let deferFocus = false;
    let shotAhead = null;
    let raw;
    if (macos && restoreTail) {
      traceJs("getAppStart");
      raw = await this.backend.tree(app, { stage: true, warm: false, tail: restoreTail });
      let decision = null;
      try {
        decision = await this.backend.restoreMinimized(app, { settle: false, tail: restoreTail });
      } catch { decision = null; }
      if (decision?.restored === true) {
        deferFocus = decision.omitFocus === true;
        raw = {
          ...raw,
          minimized: decision.minimized === true,
          parked: decision.parked === true,
          main: decision.main === true,
        };
      }
      if (!capture) traceJs("getAppReturn js");
    } else if (macos) {
      raw = await this.backend.tree(app, { stage: true, warm: false });
    } else {
      raw = await this.backend.tree(app);
      if ((raw.minimized || raw.parked) && this.backend.restoreMinimized) {
        const wasMain = raw.main === true;
        let omitFocus = !wasMain;
        if (this.backend.platform === "macos") {
          shotAhead = await this.#screenshot(app, raw);
          raw = await this.backend.tree(app);
        } else if (capture) {
          const decision = await this.backend.restoreMinimized(app, { settle: false });
          if (typeof decision?.omitFocus === "boolean") omitFocus = decision.omitFocus;
          shotAhead = await this.#screenshot(app, raw);
          await this.backend.settleRestored?.(app);
          raw = await this.backend.tree(app);
        } else {
          const decision = await this.backend.restoreMinimized(app, { settle: true });
          if (typeof decision?.omitFocus === "boolean") omitFocus = decision.omitFocus;
          raw = await this.backend.tree(app);
        }
        deferFocus = omitFocus;
      }
    }
    const previous = this.previousTextRead.get(app.id);
    const treeOptions = { showBounds: Boolean(args?.showBounds), omitFocus: deferFocus };
    const shelved = raw.minimized || raw.parked;
    if (deferFocus && previous?.snapshot && !args?.disableDiff) {
      const rendered = diffTrees(
        { ...previous.snapshot, focusedIndex: null },
        { ...previous.snapshot, focusedIndex: null },
        { ...treeOptions, omitFocus: true },
      );
      return this.#stateFrom(app, previous.snapshot, rendered, args, previous.fullText, Boolean(previous.read), shotAhead);
    }
    const forceFull = previous ? !previous.read : false;
    const snapshot = assignStableIds(raw, this.#idTable(app.id));
    if (!deferFocus && !Number.isInteger(snapshot.focusedIndex) && Number.isInteger(previous?.snapshot?.focusedIndex)) {
      snapshot.focusedIndex = previous.snapshot.focusedIndex;
    }
    this.trees.set(app.id, snapshot);
    const full = formatTree(snapshot, treeOptions);
    const same = Boolean(previous?.fullText) && normalizeTree(previous.fullText) === normalizeTree(full);
    let rendered;
    if (!previous || args?.disableDiff || forceFull) {
      rendered = { kind: "full", text: full };
    } else if (same) {
      rendered = diffTrees(snapshot, snapshot, treeOptions);
    } else {
      rendered = diffTrees(previous.snapshot, snapshot, treeOptions);
    }
    return this.#stateFrom(app, snapshot, rendered, args, full, Boolean(previous?.read) && same, shotAhead);
  }

  async #stateFrom(app, snapshot, rendered, args, fullText, initialRead = false, shotAhead = null) {
    const screenshot = shotAhead
      ?? (args?.capture === false
        ? { url: null, width: snapshot.window?.width ?? 0, height: snapshot.window?.height ?? 0 }
        : await this.#screenshot(app, snapshot, {
            restore: this.backend.platform === "macos" ? false : undefined,
          }));
    const state = {
      app: app.path || app.id,
      screenshot,
    };
    let read = Boolean(initialRead);
    Object.defineProperty(state, "text", {
      enumerable: true,
      get() {
        read = true;
        return rendered.text;
      },
    });
    this.previousTextRead.set(app.id, {
      snapshot,
      fullText: fullText ?? rendered.text,
      get read() {
        return read;
      },
    });
    this.#noteUse(app.id);
    return state;
  }

  async click(args) {
    const app = await this.#app(args?.app);
    await this.backend.unminimize?.(app);
    await this.#guard("click", args);
    const button = args.mouse_button ?? "left";
    if (!BUTTONS.has(button)) throw new SkyError("invalid_argument", `Unsupported mouse button ${button}`);
    const count = args.click_count ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 10) {
      throw new SkyError("invalid_argument", "click_count must be an integer from 1 to 10");
    }
    const node = args.element_index == null ? null : this.#node(app, args.element_index);
    const accessibilityOnly = node != null && (menuRole(node.role) || !this.#insideWindow(app, node));
    const point = accessibilityOnly ? { screenX: 0, screenY: 0 } : this.#point(app, args, true);
    await this.backend.click({
      app,
      x: point.screenX,
      y: point.screenY,
      button,
      count,
      elementIndex: node == null ? undefined : driverIndex(node),
      accessibilityOnly,
      key: args.key ? (this.target === "mac" ? args.key : toXdotoolCombo(args.key)) : undefined,
      duration: durationSeconds(args.duration),
    });
    if (Number.isInteger(args.element_index)) this.clickedFocus.set(app.id, args.element_index);
    this.#markAction(app.id);
  }

  async drag(args) {
    const app = await this.#app(args?.app);
    await this.#guard("drag", args);
    const from = this.#windowPoint(app, required(args.from_x, "from_x"), required(args.from_y, "from_y"));
    const to = this.#windowPoint(app, required(args.to_x, "to_x"), required(args.to_y, "to_y"));
    await this.backend.drag({
      app,
      fromX: from.screenX,
      fromY: from.screenY,
      toX: to.screenX,
      toY: to.screenY,
    });
    this.#markAction(app.id);
  }

  async paste(args) {
    const app = await this.#app(args?.app);
    await this.#guard("paste", args);
    const format = required(args.format, "format");
    if (!["text", "md", "html"].includes(format)) {
      throw new SkyError("invalid_argument", "format must be text, md, or html");
    }
    required(args.text, "text");
    const saved = await this.backend.clipboardGet();
    this.clipboardDirty = saved;
    const payload = { text: args.text, format };
    if (format === "md") {
      payload.markdown = args.text;
      payload.html = preserveEdgeSpaces(markdownToHtml(args.text));
      payload.text = markdownToPlain(args.text);
    } else if (format === "html") {
      payload.html = preserveEdgeSpaces(args.text);
      payload.text = htmlToPlain(args.text);
    }
    try {
      await this.backend.clipboardSet(payload);
      const combo = this.target === "mac" ? "super+v" : "ctrl+v";
      await this.backend.pressKey({ app, key: combo, duration: 0 });
    } finally {
      await this.backend.clipboardSet(saved);
      this.clipboardDirty = null;
    }
    this.#markAction(app.id);
  }

  async perform_secondary_action(args) {
    const app = await this.#app(args?.app);
    await this.#guard("perform_secondary_action", args);
    const node = this.#node(app, required(args.element_index, "element_index"));
    const action = required(args.action, "action");
    const available = (node.actions ?? []).map((name) => canonicalAction(name));
    const wanted = canonicalAction(action);
    if (!available.includes(wanted)) {
      throw new SkyError(
        "unknown_action",
        `Element ${node.index} does not expose action ${JSON.stringify(wanted)}`,
        { actions: available },
      );
    }
    await this.backend.secondary({ app, elementIndex: driverIndex(node), action: wanted });
    this.#markAction(app.id);
  }

  async press_key(args) {
    const app = await this.#app(args?.app);
    await this.#guard("press_key", args);
    const raw = required(args.key, "key");
    const key = this.target === "mac" ? raw : normalizeKeySpec(raw);
    toMacCombo(this.target === "mac" ? raw : key);
    const duration = durationSeconds(args.duration);
    this.heldKeys.push({ app: app.id, key });
    try {
      await this.backend.pressKey({ app, key, duration });
    } finally {
      this.heldKeys = this.heldKeys.filter((item) => item.key !== key || item.app !== app.id);
    }
    this.#markAction(app.id);
  }

  async scroll(args) {
    const app = await this.#app(args?.app);
    await this.#guard("scroll", args);
    const direction = DIRECTIONS.get(args?.direction);
    if (!direction) throw new SkyError("invalid_argument", "direction must be up, down, left, right, or u/d/l/r");
    const pages = args.pages == null ? 1 : Number(args.pages);
    if (!Number.isFinite(pages) || pages <= 0) throw new SkyError("invalid_argument", "pages must be a positive number");
    const node = args.element_index == null ? null : this.#node(app, args.element_index);
    const point = node ? this.#scrollPoint(app, node) : this.#point(app, args, true);
    const span = direction === "up" || direction === "down"
      ? (node?.bounds?.height || app.window?.height || 400)
      : (node?.bounds?.width || app.window?.width || 400);
    const clicks = Math.max(1, Math.round((pages * span) / 100));
    await this.backend.scroll({
      app,
      x: point.screenX,
      y: point.screenY,
      direction,
      clicks,
      pages,
      elementIndex: node == null ? undefined : driverIndex(node),
    });
    this.#markAction(app.id);
  }

  async select_text(args) {
    const app = await this.#app(args?.app);
    await this.#guard("select_text", args);
    const node = this.#node(app, required(args.element_index, "element_index"));
    const text = required(args.text, "text");
    const selectionType = args.selection_type ?? "text";
    if (!["text", "cursor_before", "cursor_after"].includes(selectionType)) {
      throw new SkyError("invalid_argument", "selection_type must be text, cursor_before, or cursor_after");
    }
    const selected = await this.backend.selectText({
      app,
      elementIndex: driverIndex(node),
      text,
      prefix: args.prefix,
      suffix: args.suffix,
      selectionType,
    });
    this.#markAction(app.id);
    if (!selected) return null;
    return { caret: selected.caret, end: selected.end, start: selected.start };
  }

  async set_value(args) {
    const app = await this.#app(args?.app);
    await this.#guard("set_value", args);
    const node = this.#node(app, required(args.element_index, "element_index"));
    if (args.value == null) throw new SkyError("missing_argument", "value is required");
    await this.backend.setValue({ app, elementIndex: driverIndex(node), value: String(args.value) });
    this.#markAction(app.id);
  }

  async type_text(args) {
    const app = await this.#app(args?.app);
    await this.#guard("type_text", args);
    if (typeof args.text !== "string") throw new SkyError("missing_argument", "text is required");
    await this.backend.typeText({ app, text: args.text });
    this.#markAction(app.id);
  }

  async turnEnded(payload = {}) {
    this.turnEvents.push({ ...payload, at: this.now() });
    await this.backend.releaseKeys?.();
    if (this.clipboardDirty) {
      await this.backend.clipboardSet(this.clipboardDirty);
      this.clipboardDirty = null;
    }
    this.heldKeys = [];
    return {
      ok: true,
      hook_event_name: payload.hook_event_name ?? null,
      session_id: payload.session_id ?? null,
      turn_id: payload.turn_id ?? null,
    };
  }

  async #app(query) {
    const app = await this.backend.ensureApp(required(query, "app"), { background: true });
    this.lastResolvedAppId = app.id;
    this.touchAppId = app.id;
    if (!this.trees.has(app.id)) {
      this.trees.set(app.id, assignStableIds(await this.backend.tree(app), this.#idTable(app.id)));
    }
    app.window = this.trees.get(app.id).window;
    return app;
  }

  #node(app, index) {
    if (typeof index !== "number" || !Number.isInteger(index)) {
      throw new SkyError("invalid_argument", "element_index must be an integer");
    }
    const snapshot = this.trees.get(app.id);
    const node = findNode(snapshot, index);
    if (!node) {
      throw new SkyError("element_not_found", `No element_index ${index} in the latest tree for ${app.id}`);
    }
    return node;
  }

  #insideWindow(app, node) {
    if (!node?.bounds) return false;
    const x = node.bounds.x + Math.floor((node.bounds.width ?? 0) / 2);
    const y = node.bounds.y + Math.floor((node.bounds.height ?? 0) / 2);
    const window = this.trees.get(app.id)?.window;
    if (!window) return false;
    return x >= 0 && y >= 0 && x < window.width && y < window.height;
  }

  #point(app, args, preferElement) {
    if (args.element_index != null && (preferElement || args.x == null || args.y == null)) {
      const node = this.#node(app, args.element_index);
      const x = node.bounds.x + Math.floor(node.bounds.width / 2);
      const y = node.bounds.y + Math.floor(node.bounds.height / 2);
      return this.#windowPoint(app, x, y);
    }
    if (args.x == null || args.y == null) {
      throw new SkyError("missing_argument", "Provide element_index or both x and y");
    }
    return this.#windowPoint(app, args.x, args.y);
  }

  #scrollPoint(app, node) {
    const window = this.trees.get(app.id)?.window;
    const bounds = node.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
    let x = bounds.x + Math.floor((bounds.width ?? 0) / 2);
    let y = bounds.y + Math.floor((bounds.height ?? 0) / 2);
    if (window) {
      const maxX = Math.max((window.width ?? 1) - 1, 0);
      const maxY = Math.max((window.height ?? 1) - 1, 0);
      x = Math.min(Math.max(x, 0), maxX);
      y = Math.min(Math.max(y, 0), maxY);
    }
    return this.#windowPoint(app, x, y);
  }

  #windowPoint(app, x, y) {
    const window = this.trees.get(app.id)?.window;
    if (!window) throw new SkyError("no_window", `No key window for ${app.id}`);
    if (x < 0 || y < 0 || x >= window.width || y >= window.height) {
      throw new SkyError("out_of_bounds", `Coordinate ${x},${y} is outside ${window.width}x${window.height}`);
    }
    return {
      x,
      y,
      screenX: window.screenX + x,
      screenY: window.screenY + y,
    };
  }

  async #guard(action, args) {
    const category = args?.policyCategory ?? args?.category ?? null;
    const decision = evaluateConfirmation(category, { preapproved: this.preapproved });
    if (this.policyHook) {
      const result = await this.policyHook({ action, args, category, decision });
      if (result && result.allow === false) {
        throw new SkyError("confirmation_required", result.message || `Blocked ${action}`, decision);
      }
      return;
    }
    if (decision.handoff || decision.confirm) {
      throw new SkyError(
        "confirmation_required",
        `Policy blocked ${action} for category ${category}`,
        decision,
      );
    }
  }

  #markAction(appId) {
    this.lastActionAt.set(appId, this.now());
  }

  #noteUse(appId) {
    const usage = this.usage.get(appId) ?? { useCount: 0 };
    usage.useCount += 1;
    usage.lastUsedDate = this.now();
    this.usage.set(appId, usage);
  }

  async #settle(appId) {
    const acted = this.lastActionAt.get(appId);
    if (acted == null) return;
    const loadingNow = async () => {
      try {
        return Boolean(await this.backend.isLoading?.(appId));
      } catch {
        return false;
      }
    };
    if (!(await loadingNow())) return;
    const start = this.now();
    while (this.now() - start < SETTLE_CAP_MS) {
      await this.sleep(SETTLE_POLL_MS);
      if (!(await loadingNow())) return;
    }
  }

  #idTable(appId) {
    let table = this.idTables.get(appId);
    if (!table) {
      table = { byKey: new Map(), nextId: 0 };
      this.idTables.set(appId, table);
    }
    return table;
  }

  async captureFresh(query, options = {}) {
    traceJs("captureFresh");
    const app = await this.forgetIfQuit(query) ?? await this.backend.ensureApp(query, { background: true });
    this.resolvedApp = app;
    this.lastResolvedAppId = app.id;
    this.touchAppId = app.id;
    if (this.backend.platform !== "macos") {
      const state = await this.get_app_state({ app: app.id, capture: true });
      return state.screenshot;
    }
    return this.#screenshot(app, { window: { width: 1, height: 1 } }, options);
  }

  async #screenshot(app, snapshot, options = {}) {
    if (this.forceScreenshotError) {
      this.captureFailures += 1;
      const raw = String(this.forceScreenshotError);
      return {
        url: null,
        width: snapshot.window?.width ?? 0,
        height: snapshot.window?.height ?? 0,
        error: freshScreenshotError(raw),
      };
    }
    traceJs("shotSend");
    const shotDir = this.#captureDir(options);
    await mkdir(shotDir, { recursive: true });
    const ext = this.target === "mac" ? "jpeg" : "png";
    const label = String(app.displayName || app.appName || "Window").replace(/[\\/:]/g, "-");
    const stamp = screenshotStamp(this.now());
    let file = path.join(shotDir, `${label} Screenshot ${stamp}.${ext}`);
    if (existsSync(file)) file = path.join(shotDir, `${label} Screenshot ${stamp} ${this.now()}.${ext}`);
    let image;
    try {
      image = await this.backend.screenshot({
        app,
        snapshot,
        path: file,
        restore: options.restore,
      });
    } catch (error) {
      return {
        url: null,
        width: snapshot.window?.width ?? 0,
        height: snapshot.window?.height ?? 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (image?.skipped === true) {
      return {
        url: null,
        width: image.width ?? snapshot.window?.width ?? 0,
        height: image.height ?? snapshot.window?.height ?? 0,
        skip: true,
      };
    }
    if (image?.error && image.fileWritten !== true) {
      return {
        url: null,
        width: image.width ?? snapshot.window?.width ?? 0,
        height: image.height ?? snapshot.window?.height ?? 0,
        error: freshScreenshotError(image.error),
      };
    }
    if (image?.bytes && !image.fileWritten) await writeFile(file, image.bytes);
    return {
      url: pathToFileURL(image?.path ?? file).href,
      width: image.width,
      height: image.height,
    };
  }
}

function freshScreenshotError(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "Could not capture the window.";
  if (text.includes("CGS_REQUIRE_INIT")) return "CoreGraphics was not initialized (CGS_REQUIRE_INIT).";
  return fitCaptureError(text);
}

const COCOA_EPOCH_MS = Date.UTC(2001, 0, 1);

function normalizeTree(text) {
  return String(text ?? "")
    .replace(/\n+The focused UI element is[\s\S]*$/, "")
    .replace(/(^|\n)(\t*)\d+\s/g, "$1$2");
}

function cocoaDay(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number" && value > 0 && value < 1e11) return Math.floor(value / 86400) * 86400;
  const ms = usedAt(value);
  if (ms == null) return null;
  const seconds = Math.floor((ms - COCOA_EPOCH_MS) / 1000);
  return Math.floor(seconds / 86400) * 86400;
}

function usedAt(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function driverIndex(node) {
  return node.driverIndex ?? node.index;
}

export async function createSky(options = {}) {
  const { createBackend } = await import("./backends/index.mjs");
  const backend = options.backend ?? await createBackend(options);
  return new Sky(backend, options);
}
