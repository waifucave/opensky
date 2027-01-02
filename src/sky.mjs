import { appendFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { checkLogin, desktopOperation, lockedRefusal, menuText } from "./locked-apps.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SkyError } from "./errors.mjs";
import { AttachedPointer } from "./pointer.mjs";
import { calls, refuseStopped } from "./call-context.mjs";
import { ScreenView, oldPicture, sameDisplay } from "./screen-view.mjs";
import { AttachedWindow, chooseWindow, displayOf, overlap } from "./screen-window.mjs";
import { isOffLimits, refuseOffLimits } from "./app-rules.mjs";
import { questionsOpen } from "./system-question.mjs";
import { durationSeconds, secondsOf, normalizeKeySpec, toMacCombo, toXdotoolCombo } from "./keys.mjs";
import { evaluateConfirmation } from "./policy.mjs";
import { fitCaptureError } from "./capture-error.mjs";
import { htmlToPlain, markdownToHtml, markdownToPlain, preserveEdgeSpaces } from "./rich-text.mjs";
import { isOmittedNonRunning, orderListedApps } from "./listed-apps.mjs";
import { assignStableIds, canonicalAction, diffTrees, findNode, formatTree, humanRole, renderTreeRead, surelySame } from "./tree.mjs";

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

/** How many windows a session's pictures are kept of. */
const WINDOWS = 20;
const PERSON_WAIT_MS = 400;
/** How long an app has to take a paste that was sent to it as keys, before the clipboard is the person's again. */
const PASTE_READ_MS = 300;
const PERSON_WAIT_TURNS = 8;
const BACKGROUND_WAIT_MS = 15_000;

// Only an unsent Mac mouse-down can ask for this. Wait outside the
// driver so unrelated apps can proceed. A Stop cancels even a quiet-time
// query whose reply hasn't arrived; only the original action can post.
export async function waitForTyping({ error, deadline, signal, pause, now = () => performance.now() }) {
  const { pid, ms } = error.details.typingInFront;
  let timer, limit, abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(new SkyError("stopped", "This call was stopped."));
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    limit = setTimeout(() => reject(error), Math.max(0, deadline - now()));
  });
  try {
    let remaining = ms;
    while (remaining > 0) {
      await Promise.race([stopped, new Promise((resolve) => { timer = setTimeout(resolve, remaining); })]);
      if (now() >= deadline) throw error;
      remaining = await Promise.race([stopped, pause(pid)]);
    }
    if (now() >= deadline) throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(limit);
    signal?.removeEventListener("abort", abort);
  }
}

function clipboardPayload(text, format) {
  if (format === "md") return { text: markdownToPlain(text), format, markdown: text, html: preserveEdgeSpaces(markdownToHtml(text)) };
  if (format === "html") return { text: htmlToPlain(text), format, html: preserveEdgeSpaces(text) };
  return { text, format };
}

function required(value, name) {
  if (value == null || value === "") throw new SkyError("missing_argument", `${name} is required`);
  return value;
}

function menuRole(role) {
  return /menu/i.test(String(role ?? ""));
}

/** Another input that is part of the same act: it keeps whose it is, and the app it is for. */
const keyOf = (act, key) => ({ kind: "pressKey", ...key, app: act.app, ...(act.owner == null ? {} : { owner: act.owner }) });

/** The app took the text and made something else of it: what the field holds now, for the caller to read. */
const madeOf = (done) => (typeof done?.holds === "string" || done?.notes?.length ? { ...(typeof done.holds === "string" ? { holds: done.holds } : {}), ...(done.notes?.length ? { notes: done.notes } : {}) } : undefined);
const NOT_SEEN_PASTED = "The app gave no sign that it took the paste, so it may not have been pasted. Look before going on.";
const COPY_CUT = "Of what the person had copied before, only a part could be put back on their clipboard. Tell them.";
const COPY_LEFT = "What the person had copied before was not put back on their clipboard: the same words were copied there again meanwhile. Tell them if they may still need it.";
const COPY_GONE = "What the person had copied before could not be put back on their clipboard. Tell them if it still isn't there.";

export class Sky {
  constructor(backend, options = {}) {
    this.backend = backend;
    this.pointer = new AttachedPointer(backend);
    this.target = backend.platform === "macos" ? "mac" : backend.platform;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.policyHook = options.policyHook ?? null;
    this.preapproved = options.preapproved ?? [];
    // Tests pin a directory. By default the first screenshot of a cell sits directly
    // in the service directory, with no `<n>/`, and later screenshots in that same cell
    // use `/2/`, `/3/`, … The counter resets at each cell.
    this.fixedShotDir = options.shotDir ?? null;
    this.captureRoot = options.captureRoot ?? path.join(tmpdir(), "com.opensky.cua");
    this.captureOrdinal = 0;
    this.usage = new Map();
    this.trees = new Map();
    // A picture-only read can show a different window from the last numbered list.
    this.pointWindows = new Map();
    this.readWindows = new WeakMap();
    this.idTables = new Map();
    this.previousTextRead = new Map();
    this.readApps = new Map();
    this.lockedMenus = new Map();
    this.needsFreshRead = new Set();
    this.captureFailures = 0;
    this.forceScreenshotError = options.forceScreenshotError ?? null;
    this.lastActionAt = new Map();
    this.clickedFocus = new Map();
    // Per-target observations contain only driver tokens, never window pixels.
    this.unanswered = new Map();
    this.clipboardDirty = null;
    this.heldKeys = [];
    this.turnEvents = [];
    this.acting = new Set();
    this.screenViews = new Map();
    this.windowsLeaving = new Set();
    /** The display the last picture or reading of the screen was of, by the driver's id. */
    this.screenDisplay = undefined;
    /** Set where the host wants the sign: takes the person's keyboard for the call that runs, on this display, and returns `{ owner, release }` (cua.mjs). */
    this.takeKeyboard = null;
  }

  setPolicyHook(hook) {
    this.policyHook = hook;
  }

  resetCaptureOrdinal() {
    this.captureOrdinal = 0;
  }

  #captureDir(options = {}) {
    if (this.fixedShotDir) return this.fixedShotDir;
    // getScreenshot does not consume the ordinal: a get_app_state after it in the
    // same cell is still /2/, because only the counted captures move the ordinal.
    if (options.count === false) {
      const next = this.captureOrdinal + 1;
      if (next <= 1) return this.captureRoot;
      return path.join(this.captureRoot, String(next));
    }
    this.captureOrdinal += 1;
    if (this.captureOrdinal <= 1) return this.captureRoot;
    return path.join(this.captureRoot, String(this.captureOrdinal));
  }

  resetSession(session = this.currentCallMeta?.["moss/session"]) {
    this.pointer.end();
    this.lockedMenus.clear();
    this.needsFreshRead.clear();
    this.trees.clear();
    this.pointWindows.clear();
    this.idTables.clear();
    this.previousTextRead.clear();
    this.lastActionAt.clear();
    this.clickedFocus?.clear();
    this.unanswered?.clear();
    this.clipboardDirty = null;
    this.heldKeys = [];
    this.screenViews.get(session ?? null)?.clear("runtime reset");
    this.screenTree = null;
  }

  remembersApp(query) {
    const cached = this.resolvedApp;
    if (!cached) return null;
    const needle = String(query ?? "");
    const folded = needle.toLowerCase();
    if (cached.id === needle || cached.path === needle || String(cached.displayName ?? "").toLowerCase() === folded) return cached;
    return null;
  }

  // Only a change of login state invalidates the session's ordinary app and
  // screen targets. Keep the high-water marks so an old number cannot be reused.
  observeLogin(stamp) {
    if (this.loginStamp === stamp) return;
    this.loginStamp = stamp;
    for (const id of this.readApps.keys()) this.needsFreshRead.add(id);
    this.resolvedApp = null;
    this.screenDisplay = undefined;
    this.trees.clear();
    this.pointWindows.clear();
    this.previousTextRead.clear();
    this.clickedFocus.clear();
    this.unanswered.clear();
    this.lastActionAt.clear();
    this.lockedMenus.clear();
    for (const table of this.idTables.values()) table.byKey.clear();
    this.endScreen(this.currentCallMeta?.["moss/session"] ?? null, "lock changed");
  }

  async #lockedState(query, capture, pictureOnly = false) {
    const op = desktopOperation();
    if (!op?.app) throw lockedRefusal();
    await checkLogin(this);
    if (!pictureOnly) this.lockedMenus.delete(op.app.id);
    let file;
    if (capture) {
      const dir = this.#captureDir({ count: !pictureOnly });
      await mkdir(dir, { recursive: true });
      file = path.join(dir, `Window ${randomUUID()}.jpeg`);
    }
    this.refuseStopped();
    // This read can launch an app. Stop must reach its request in the driver.
    const result = await this.#track(this.backend.lockedState(query, op.app, op.stamp, file, pictureOnly));
    await checkLogin(this);
    const app = result.app;
    if (result.stamp !== op.stamp || app?.id !== op.app.id || (op.app.pid && op.app.pid !== app.pid)) throw windowChanged();
    this.lastResolvedAppId = this.touchAppId = app.id;
    this.readApps.set(app.id, { id: app.id, path: app.path, displayName: app.displayName });
    this.#noteUse(app.id);
    const screenshot = { url: file && result.fileWritten ? pathToFileURL(file).href : null, width: result.width, height: result.height, error: result.error };
    if (pictureOnly) return screenshot;
    return { app: app.path || app.id, screenshot, text: menuText(this, result, Boolean(screenshot.url), this.#idTable(app.id)) };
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
      return { id: needle, displayName: needle, path: needle.startsWith("/") ? needle : "", isRunning: false, guessed: true };
    }
    return null;
  }

  // The one installed or running app a name, path or identifier means, without opening it; null when there is none.
  async identifyApp(query) {
    if (typeof this.backend.identifyApp === "function") {
      const app = await this.backend.identifyApp(query);
      return app?.id ? app : null;
    }
    const found = await this.lookupApp(query);
    return found && !found.guessed ? found : null;
  }

  // An app's own icon as a small PNG in base64, or null where the system gives none.
  async appIcon(id) {
    return typeof this.backend.appIcon === "function" ? (await this.backend.appIcon(id)) || null : null;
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
    if (desktopOperation()?.locked) return this.#lockedState(query, capture);
    if (desktopOperation()) await checkLogin(this);
    const macos = this.backend.platform === "macos" && this.backend.restoreMinimized;
    // A state read with capture:false (getApp / getAXState) walks the tree, then unparks.
    // The walk is recorded before any capture stream, so a minimized getAXState keeps the
    // focus line it had. Switch-park getApp and a minimized getAXState then open the stream
    // and, after the unpark, wait for a frame that shows the window has moved.
    // Front-app getApp still warms after the unpark. Plain get_app_state does not unpark.
    const restoreTail = args?.capture === false ? (args?.hold === true ? "auto" : "list") : "";
    let app = await this.forgetIfQuit(query);
    if (!app) {
      app = await this.backend.ensureApp(query, { background: true });
    }
    this.resolvedApp = app;
    this.lastResolvedAppId = app.id;
    this.touchAppId = app.id;
    this.readApps.set(app.id, { id: app.id, path: app.path, displayName: app.displayName });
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
    this.refuseStopped();
    const last = this.previousTextRead.get(app.id);
    const old = last?.snapshot?.windowRef;
    const previous = old && (!raw.windowRef || !sameWindow(old, raw.windowRef)) ? null : last;
    if (raw.windowRef) this.pointWindows.set(app.id, raw.windowRef);
    const treeOptions = { showBounds: Boolean(args?.showBounds), omitFocus: deferFocus, offset: args?.offset };
    const shelved = raw.minimized || raw.parked;
    if (deferFocus && previous?.snapshot && !args?.disableDiff && args?.offset === undefined) {
      const rendered = diffTrees(
        { ...previous.snapshot, focusedIndex: null },
        { ...previous.snapshot, focusedIndex: null },
        { ...treeOptions, omitFocus: true },
      );
      return this.#stateFrom(app, previous.snapshot, rendered, args, previous.fullText, Boolean(previous.read), shotAhead);
    }
    const snapshot = assignStableIds(raw, this.#idTable(app.id));
    if (!deferFocus && !Number.isInteger(snapshot.focusedIndex) && Number.isInteger(previous?.snapshot?.focusedIndex)) {
      snapshot.focusedIndex = previous.snapshot.focusedIndex;
    }
    this.trees.set(app.id, snapshot);
    const { rendered, full, same } = renderTreeRead(previous, snapshot, { ...treeOptions, disableDiff: args?.disableDiff });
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
    if (desktopOperation()) await checkLogin(this);
    if (snapshot.windowRef) this.readWindows.set(state, snapshot.windowRef);
    this.checkPicture(state, screenshot);
    let read = Boolean(initialRead);
    Object.defineProperty(state, "text", {
      enumerable: true,
      get() {
        read = true;
        return rendered.text;
      },
    });
    const last = this.previousTextRead.get(app.id);
    if (last && last.fullText !== fullText) this.unanswered.delete(app.id);
    this.previousTextRead.set(app.id, {
      snapshot,
      fullText: fullText ?? rendered.text,
      get read() {
        return read;
      },
    });
    this.#noteUse(app.id);
    this.needsFreshRead.delete(app.id);
    return state;
  }

  async click(args, { look = true } = {}) {
    const op = desktopOperation();
    if (op?.locked) {
      const menu = op.menu;
      if (!menu || this.lockedMenus.get(op.app.id)?.get(args.element_index) !== menu) throw lockedRefusal();
      await this.#guard("click", args);
      this.lockedMenus.delete(op.app.id);
      await this.unlessPerson(() => this.backend.pressLockedMenu(op.app.id, menu));
      return;
    }
    const app = await this.#app(args?.app, true);
    if (!app.windowRef) await this.backend.unminimize?.(app);
    await this.#guard("click", args);
    const button = args.mouse_button ?? "left";
    if (!BUTTONS.has(button)) throw new SkyError("invalid_argument", `Unsupported mouse button ${button}`);
    const count = args.click_count ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 10) {
      throw new SkyError("invalid_argument", "click_count must be an integer from 1 to 10");
    }
    const asActive = this.#asActive(args);
    if (asActive && (button !== "left" || count !== 1 || args.key)) {
      throw new SkyError("invalid_argument", "asActive goes with one plain left click: no other button, no double click and no key. Nothing was pressed.");
    }
    const node = args.element_index == null ? null : this.#node(app, args.element_index);
    const accessibilityOnly = node != null && (menuRole(node.role) || !this.#insideWindow(app, node));
    if (asActive && accessibilityOnly) throw new SkyError("invalid_argument", "That element has no place in the window to press, which asActive needs. Nothing was pressed.");
    const point = accessibilityOnly ? { screenX: 0, screenY: 0, windowRef: app.windowRef } : this.#point(app, args, true);
    const target = this.#observation(app, point.windowRef, look,
      ["click", point.x, point.y, args.element_index, button, count, args.key, args.duration, ...(asActive ? ["as active"] : [])]);
    const seen = await this.#onElement(node, () => this.backend.click({
      app,
      windowRef: point.windowRef,
      x: point.screenX,
      y: point.screenY,
      button,
      count,
      elementIndex: node == null ? undefined : driverIndex(node),
      accessibilityOnly,
      key: args.key ? (this.target === "mac" ? args.key : toXdotoolCombo(args.key)) : undefined,
      duration: durationSeconds(args.duration),
      look: target.look,
      quiet: target.quiet,
      ...(asActive ? { asActive } : {}),
    }));
    if (Number.isInteger(args.element_index)) this.clickedFocus.set(app.id, args.element_index);
    this.#markAction(app.id);
    if (look || seen?.asActive) return this.#answered(app, target.key, seen);
  }

  async drag(args, { look = true } = {}) {
    const app = await this.#app(args?.app, true);
    await this.#guard("drag", args);
    const asActive = this.#asActive(args);
    const from = this.#windowPoint(app, required(args.from_x, "from_x"), required(args.from_y, "from_y"));
    const to = this.#windowPoint(app, required(args.to_x, "to_x"), required(args.to_y, "to_y"));
    const target = this.#observation(app, from.windowRef, look, ["drag", from.x, from.y, to.x, to.y, ...(asActive ? ["as active"] : [])]);
    const seen = await this.unlessPerson(() => this.backend.drag({
      app,
      windowRef: from.windowRef,
      fromX: from.screenX,
      fromY: from.screenY,
      toX: to.screenX,
      toY: to.screenY,
      look: target.look,
      quiet: target.quiet,
      ...(asActive ? { asActive } : {}),
    }));
    this.#markAction(app.id);
    if (look || seen?.asActive) return this.#answered(app, target.key, seen);
  }

  /** Whether this press goes out as to the active app: only where the caller says so, and never instead of another or after one. */
  #asActive({ as_active: wanted }) {
    if (wanted == null || wanted === false) return false;
    if (wanted !== true) throw new SkyError("invalid_argument", "asActive is true or false. Nothing was pressed.");
    if (this.backend.asActive !== true) throw new SkyError("as_active_unavailable", "asActive works on a Mac only. Nothing was pressed.");
    return true;
  }

  #observation(app, ref, look, action) {
    if (!look) return { look: false };
    const key = JSON.stringify([ref?.pid, ref?.id, ref?.sheet, ref?.width, ref?.height, ...action]);
    const known = this.unanswered.get(app.id);
    return { key, look: !known?.has(key), quiet: known?.get(key) };
  }

  /** What came of an act: `changed` where that was seen, and `bare` where nothing the app lists took it, so that it went out as a mouse event alone. One as to
   *  the active app says so in any case (`asActive`), and whether the person had to be given something back (`gaveBack`) or went there themselves (`wentThere`). */
  #answered(app, key, seen) {
    if (seen?.asActive) {
      const { asActive, changed, gaveBack, wentThere } = seen;
      this.#seen(app, key, seen);
      return { asActive, ...(changed === undefined ? {} : { changed }), ...(gaveBack === undefined ? {} : { gaveBack }), ...(wentThere ? { wentThere } : {}) };
    }
    return this.#seen(app, key, seen);
  }

  #seen(app, key, seen) {
    const bare = seen?.bare === true ? { bare: true } : {};
    if (seen?.changed === true || seen?.repainted) this.unanswered.delete(app.id);
    if (seen?.changed !== false) return bare.bare ? { ...bare, ...(seen.changed ? { changed: true } : {}) } : undefined;
    const known = this.unanswered.get(app.id) ?? new Map();
    known.set(key, seen.quiet);
    if (known.size > 64) known.delete(known.keys().next().value);
    this.unanswered.set(app.id, known);
    return { changed: false, ...bare };
  }

  async paste(args) {
    const app = await this.#app(args?.app);
    await this.#guard("paste", args);
    const format = required(args.format, "format");
    if (!["text", "md", "html"].includes(format)) {
      throw new SkyError("invalid_argument", "format must be text, md, or html");
    }
    required(args.text, "text");
    const direct = format === "text" && this.backend.pasteText ? await this.#typing(() => this.backend.pasteText({ app, text: args.text })) : null;
    const done = direct ?? await this.#track(this.#withClipboard(args.text, format, async () => {
      const combo = this.target === "mac" ? "super+v" : "ctrl+v";
      return this.#typing((keys) => this.backend.pressKey({ app, key: combo, duration: 0, keys, paste: true }));
    }));
    this.#markAction(app.id);
    return madeOf(done);
  }

  async #withClipboard(text, format, paste) {
    this.refuseStopped();
    // One that couldn't be put back before comes first: it would be lost with this one.
    await this.#clipboardBack();
    if (this.clipboardDirty) throw new SkyError("clipboard_unavailable", "What the person had copied before the last paste still can't be put back on their clipboard, and another paste would lose it. Nothing was pasted. Type the text instead, or try again later.");
    const saved = await this.backend.clipboardGet();
    this.refuseStopped();
    const ours = clipboardPayload(text, format);
    this.clipboardDirty = { ...saved, over: ours.text };
    const notes = [];
    let done, there = false;
    try {
      await this.backend.clipboardSet(ours, { initial: true });
      there = true;
      this.refuseStopped();
      done = await paste();
      // A key press is over before the app has read the clipboard: put back at once, a slow app would paste what the person had copied. A driver waits
      // until it sees that the app took it (`taken`); an older one doesn't know that.
      const keyed = done?.how === "foreground";
      if (keyed && done.taken === undefined) await this.sleep(PASTE_READ_MS);
      if (done?.taken === false || (keyed && done.taken !== true)) notes.push(NOT_SEEN_PASTED);
    } catch (error) {
      const lost = await this.#clipboardBack();
      // (Where the script's text didn't get there, what the person had copied stayed.)
      if (lost && there && error instanceof Error) error.message += ` ${lost}`;
      throw error;
    }
    const lost = await this.#clipboardBack();
    if (lost) notes.push(lost);
    return { ...done, notes };
  }

  /** Puts back what the person had copied, unless something else than the script's text (`over`) is on the clipboard by then: that is a newer copy of
   *  theirs. Says what went wrong; what couldn't be put back is tried again at the end of the call, in the same way. */
  async #clipboardBack() {
    if (!this.clipboardDirty) return undefined;
    try {
      const back = await this.backend.clipboardSet(this.clipboardDirty);
      this.clipboardDirty = null;
      return { part: COPY_CUT, left: COPY_LEFT }[back?.put];
    } catch {
      return COPY_GONE;
    }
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
    await this.#onElement(node, () => this.backend.secondary({ app, elementIndex: driverIndex(node), action: wanted }));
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
    let done;
    try {
      done = await this.#typing((keys) => this.backend.pressKey({ app, key, duration, keys }));
    } finally {
      this.heldKeys = this.heldKeys.filter((item) => item.key !== key || item.app !== app.id);
    }
    this.#markAction(app.id);
    return madeOf(done);
  }

  async scroll(args) {
    const app = await this.#app(args?.app, true);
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
    await this.#onElement(node, () => this.backend.scroll({
      app,
      windowRef: point.windowRef,
      x: point.screenX,
      y: point.screenY,
      direction,
      clicks,
      pages,
      elementIndex: node == null ? undefined : driverIndex(node),
    }));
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
    const selected = await this.#onElement(node, () => this.backend.selectText({
      app,
      elementIndex: driverIndex(node),
      text,
      prefix: args.prefix,
      suffix: args.suffix,
      selectionType,
    }));
    this.#markAction(app.id);
    if (!selected) return null;
    return { caret: selected.caret, end: selected.end, start: selected.start };
  }

  async set_value(args) {
    const app = await this.#app(args?.app);
    await this.#guard("set_value", args);
    const node = this.#node(app, required(args.element_index, "element_index"));
    if (args.value == null) throw new SkyError("missing_argument", "value is required");
    // Anything else would stand in the field as "[object Object]".
    if (!["string", "number", "boolean"].includes(typeof args.value)) throw new SkyError("invalid_argument", "value must be text, a number, or true or false");
    const done = await numbered(node, this.#typing((keys) => this.backend.setValue({ app, elementIndex: driverIndex(node), value: String(args.value), keys })));
    this.#markAction(app.id);
    return madeOf(done);
  }

  async type_text(args) {
    const app = await this.#app(args?.app);
    await this.#guard("type_text", args);
    if (typeof args.text !== "string") throw new SkyError("missing_argument", "text is required");
    const done = await this.#typing((keys) => this.backend.typeText({ app, text: args.text, keys }));
    this.#markAction(app.id);
    return madeOf(done);
  }

  // Foreground mode. Keep only picture geometry, never pixels.
  screenView(session = this.currentCallMeta?.["moss/session"]) {
    const key = typeof session === "string" && session ? session : null;
    if (!this.screenViews.has(key)) this.screenViews.set(key, new ScreenView());
    return this.screenViews.get(key);
  }

  endScreen(session, reason = "screen use ended") {
    this.pointer.end(reason === "screen use ended" ? "done" : "hide");
    const view = this.screenViews.get(session);
    if (!view) return;
    for (const win of view.windows.values()) this.#leaving(win.rest());
    // As the pictures of a display, a window's count on after a turn, and after no other end.
    if (reason !== "screen use ended") {
      for (const win of view.windows.values()) win.open = false;
      view.windows.clear();
    }
    view.end(reason);
    if (this.screenPointer?.view === view) this.screenPointer = null;
    if (!view.notice && !view.frames.size && !view.windows.size) this.screenViews.delete(session);
    if (view === this.screenTree?.view) this.screenTree = null;
  }

  // A window goes back to its place by itself; a driver is closed after that.
  #leaving(done) {
    this.windowsLeaving.add(done);
    void done.finally(() => this.windowsLeaving.delete(done));
    return done;
  }

  /** Every window that was moved out of the way is back, as far as it can be. */
  async windowsBack() {
    await Promise.allSettled([...this.windowsLeaving]);
  }

  /** Every session's use of its windows is over. */
  async endWindows() {
    for (const key of [...this.screenViews.keys()]) if (this.screenViews.get(key).windows.size) this.endScreen(key);
    await this.windowsBack();
  }

  async windowAttach(app, wanted, view = this.screenView()) {
    const ends = view.ends;
    let said = await this.backend.screenWindow({ app });
    this.refuseStopped();
    if (!said.app) throw new SkyError("app_not_running", `${app.displayName} is not running. Open it first, with cua.getApp(${JSON.stringify(app.displayName)}).`);
    const { id } = chooseWindow(said.app, said.windows, wanted);
    const win = view.windows.get(id) ?? new AttachedWindow(this, said.app, id);
    win.title = said.windows.find((one) => one.id === id)?.title ?? "";
    await this.#windowForward(win);
    view.checkUse(ends);
    win.open = true;
    win.resting = false;
    view.windows.delete(id);
    view.windows.set(id, win);
    for (const [other, one] of view.windows) if (view.windows.size > WINDOWS && !one.open) view.windows.delete(other);
    const live = this.windowUse(win, view, ends);
    let now;
    win.attaching = true;
    try {
      now = await win.makeRoom(await win.now(live), live, { smaller: true, wait: true });
    } finally {
      win.attaching = false;
    }
    const others = said.windows.filter((one) => one.id !== id).slice(0, 12).map((one) => `${JSON.stringify(one.title)} (${one.id})`);
    const text = `${win.notice}Attached to the window ${JSON.stringify(win.title)} of ${said.app.displayName}, ${Math.round(now.width)}x${Math.round(now.height)}.`
      + (others.length ? ` Its other windows: ${others.join(", ")}; attach(${JSON.stringify(said.app.displayName)}, { window: title or number }) takes one.` : "")
      + await win.questionsNow(now);
    win.notice = "";
    return { id, title: win.title, app: said.app.displayName, text };
  }

  async #windowForward(win) {
    await this.unlessPerson(() => this.backend.screenWindow({ app: win.app, id: win.id, front: true }));
    this.refuseStopped();
  }

  /** The first call of a new use: the window comes forward again, as by attaching it. */
  async windowResume(win, live) {
    await win.now(live).catch((error) => { if (error?.code !== "window_gone" || !win.returns) throw error; });
    await this.#windowForward(win);
    live();
    win.attaching = true;
    try { await win.now(live); } finally { win.attaching = false; }
    win.resting = false;
  }

  attachedWindow(id, view = this.screenView()) {
    const win = view.windows.get(id);
    if (!win?.open) throw new SkyError("window_detached", "This window is not attached any more. Attach it again with cua.screen.attach(name) if you still need it.");
    return win;
  }

  /** Throws once this use of the window is over: the host ended it, or the window was detached. */
  windowUse(win, view = this.screenView(), ends = view.ends) {
    return () => {
      this.refuseStopped();
      view.checkUse(ends);
      if (!win.open) throw new SkyError("window_detached", "The window was detached meanwhile. Nothing more was done.");
    };
  }

  async windowDetach(id, view = this.screenView()) {
    const win = view.windows.get(id);
    if (!win) return;
    win.open = false;
    await this.#leaving(win.rest());
  }

  /** An act in an attached window, for its place now. `room`: it may be moved from under what covers it first. */
  async windowAct(win, live, method, payload, room = false) {
    const act = { kind: method, points: [] };
    const point = (target) => { act.points.push(win.point(target)); };
    if (["click", "move", "scroll"].includes(method)) point(payload.target);
    if (method === "drag") { point(payload.from); point(payload.to); }
    this.#screenOptions(act, method, payload);
    let now = await win.now(live);
    if (room) now = await win.makeRoom(now, live, { wait: true });
    act.app = win.app;
    act.places = win.aim(act, now);
    const { displays } = await this.backend.screenInfo();
    const frames = act.points.map((one) => one.frame);
    delete act.points;
    for (const [name, value] of Object.entries({
      places: act.places, landsIn: [win.app], shownOn: displayOf(displays, now)?.id,
      checkView: () => { live(); if (frames.some((frame) => win.frames.get(frame.id) !== frame)) throw new SkyError("screen_changed", "That picture is too old. Look again."); },
    })) Object.defineProperty(act, name, { value, enumerable: false });
    return act;
  }

  async screenFront() {
    return (await this.backend.screenInfo()).front ?? null;
  }

  #display(info, wanted) {
    const displays = info.displays ?? [];
    if (wanted != null) {
      const found = displays[wanted];
      if (!Number.isInteger(wanted) || !found) throw new SkyError("invalid_argument", `There is no display ${wanted}; there are ${displays.length}, counted from 0`);
      return found;
    }
    const window = info.front?.window;
    const holds = (display) => window && window.x + window.width / 2 >= display.x && window.x + window.width / 2 < display.x + display.width
      && window.y + window.height / 2 >= display.y && window.y + window.height / 2 < display.y + display.height;
    return displays.find(holds) ?? displays.find((display) => display.main) ?? displays[0];
  }

  async screen_state(front, view = this.screenView(), offset) {
    const ends = view.ends;
    const info = await this.backend.screenInfo();
    this.refuseStopped();
    view.checkUse(ends);
    if (front?.id && info.front?.id !== front.id) throw new SkyError("front_changed", "Another app came to the front. Nothing was read; read the screen again.");
    const display = this.#display(info);
    if (!display) throw new SkyError("no_display", "There is no display to work on.");
    this.screenDisplay = display.id;
    view.state(info.displays, display);
    this.screenTree = null;
    const lines = [`Screen ${display.width}x${display.height}, display ${info.displays.indexOf(display)} of ${info.displays.length}.${this.#alerts(info)}${this.#questions(info, display, (one) => { const part = overlap(one, display); return part && `[${[part.x - display.x, part.y - display.y, part.width, part.height]}]`; })}`];
    if (!info.front) return { text: `${lines[0]} No app is in front.` };
    if (isOffLimits(info.front)) {
      // A question of the system in front stops nobody who works beside it; its own elements are nobody's but the person's.
      if (!info.front.question) refuseOffLimits(info.front);
      return { text: `${lines[0]} That question is in front, so no elements are listed. cua.screen.getScreenshot() shows what can be pressed beside it, and attaching an app's window or cua.getApp(name) works as before.` };
    }
    lines.push(`In front: ${info.front.displayName} (${info.front.id}).`);
    let raw = null;
    try {
      raw = await this.backend.tree(info.front);
    } catch (error) {
      lines.push(`Its window could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.refuseStopped();
    view.checkUse(ends);
    if (raw) {
      this.#sameList(info.front.id, raw);
      const snapshot = assignStableIds(raw, { byKey: new Map(), nextId: 0 });
      this.screenTree = { appId: info.front.id, snapshot, view, display: display.id };
      lines.push(formatTree(snapshot, { screen: true, offset }));
    }
    return { text: lines.join("\n") };
  }

  // A driver keeps one list for an app, its newest. A reading of the whole screen is one too, so the numbers this session has
  // for the app from its own last list go on to mean the same elements in it. In another window they mean nothing, and neither does one whose element
  // can't be told for sure in the new list. The app's next reading is then a whole one, with the numbers there are now.
  #sameList(appId, raw) {
    const had = this.trees.get(appId);
    if (!had) return;
    const table = this.#idTable(appId);
    const sure = had.windowRef && raw.windowRef && !sameWindow(had.windowRef, raw.windowRef) ? new Set() : surelySame(had, assignStableIds(raw));
    if (sure) {
      for (const key of [...table.byKey.keys()]) if (!sure.has(key)) table.byKey.delete(key);
      this.previousTextRead.delete(appId);
    }
    this.trees.set(appId, assignStableIds(raw, table));
  }

  // An app's crash alert lies over everything, and its program is in no list of apps.
  #alerts(info) {
    return info.alerts?.length ? ` There is ${info.alerts.join(", and ")}. Its buttons can be clicked here, or with cua.getApp("UserNotificationCenter").` : "";
  }

  /** What a question of the system asks, and where it lies on this display: `at` names its place. */
  #questions(info, display, at) {
    return questionsOpen(info.questions, (one) => {
      const place = at(one);
      return place ? `lies at ${place}` : overlap(one, display) ? "is open outside this area" : "is open on another display";
    }, this.asksQuestions?.() === true);
  }

  async screen_picture(options = {}, view = this.screenView()) {
    const revision = view.revision;
    const info = await this.backend.screenInfo();
    this.refuseStopped();
    if (revision !== view.revision) throw new SkyError("screen_changed", "The view changed. Look again.");
    view.checkLayout(info.displays);
    const fallback = this.#display(info, options.display);
    if (!fallback) throw new SkyError("no_display", "There is no display to work on.");
    const plan = view.plan(info.displays, fallback, options);
    const display = plan.source;
    this.screenDisplay = display.id;
    const image = await this.takeScreen({ display, leaveOut: options.leaveOut ?? [] });
    if (image.error) return image;
    return { ...image, publish: () => { this.refuseStopped(); return plan.publish(image, () => this.#alerts(info) + this.#questions(info, display, (one) => view.place(one))); } };
  }

  /** A picture of a display, a part of it, or some windows of it, written where this session's pictures go. */
  async takeScreen(request) {
    const shotDir = this.#captureDir();
    await mkdir(shotDir, { recursive: true });
    const ext = this.target === "mac" ? "jpeg" : "png";
    const file = path.join(shotDir, `Screen ${screenshotStamp(this.now())} ${this.now()}.${ext}`);
    const image = await this.backend.screenPicture({ ...request, path: file });
    this.refuseStopped();
    if (image?.changed) return { changed: true };
    if (image?.error) return { url: null, error: image.error };
    if (image?.bytes) await writeFile(file, image.bytes);
    return {
      url: pathToFileURL(image?.path ?? file).href, width: image.width, height: image.height, area: image.area,
      ...(Array.isArray(image.sign) ? { sign: image.sign } : {}), ...(image.old ? { old: image.old } : {}),
    };
  }

  #screenPoint(target, view) {
    if (Number.isInteger(target)) {
      const tree = this.screenTree;
      if (!tree || tree.view !== view) throw new SkyError("missing_argument", "Read the screen with cua.screen.getState() before using element numbers");
      const node = findNode(tree.snapshot, target);
      if (!node) throw new SkyError("element_not_found", `No element_index ${target} in the latest tree for the screen`);
      const window = tree.snapshot.window;
      return {
        x: window.screenX + node.bounds.x + Math.floor(node.bounds.width / 2),
        y: window.screenY + node.bounds.y + Math.floor(node.bounds.height / 2),
        appId: tree.appId,
      };
    }
    if (!Array.isArray(target) || !Number.isFinite(target[0]) || !Number.isFinite(target[1])) {
      throw new SkyError("invalid_argument", "A target on the screen is an element number or a point [x, y]");
    }
    return view.point(target);
  }

  // How an act is done, whatever it is aimed at.
  #screenOptions(act, method, payload) {
    if (method === "click") {
      act.button = payload.mouseButton ?? "left";
      act.count = payload.clickCount ?? 1;
      if (!BUTTONS.has(act.button)) throw new SkyError("invalid_argument", `Unsupported mouse button ${act.button}`);
      if (!Number.isInteger(act.count) || act.count < 1 || act.count > 10) throw new SkyError("invalid_argument", "clickCount must be an integer from 1 to 10");
      act.duration = durationSeconds(secondsOf(payload.durationMs));
      if (payload.key) act.modifiers = payload.key;
    } else if (method === "scroll") {
      act.direction = DIRECTIONS.get(payload.direction);
      act.pages = payload.pages == null ? 1 : Number(payload.pages);
      if (!act.direction) throw new SkyError("invalid_argument", "direction must be up, down, left, right, or u/d/l/r");
      if (!Number.isFinite(act.pages) || act.pages <= 0) throw new SkyError("invalid_argument", "pages must be a positive number");
    } else if (method === "typeText" || method === "paste") {
      if (typeof payload.text !== "string" || !payload.text) throw new SkyError("missing_argument", "text is required");
      act.text = payload.text;
      if (method === "paste") {
        act.format = payload.format;
        if (!["text", "md", "html"].includes(act.format)) throw new SkyError("invalid_argument", "format must be text, md, or html");
      }
    } else if (method === "pressKey") {
      act.key = this.target === "mac" ? required(payload.key, "key") : normalizeKeySpec(required(payload.key, "key"));
      toMacCombo(act.key);
      act.duration = durationSeconds(secondsOf(payload.durationMs));
    }
  }

  // Works out an act and the app it lands in, before anything is asked or sent.
  async screenAct(method, payload) {
    const act = { kind: method };
    let endElementApp;
    const view = this.screenView();
    const ends = view.ends;
    const frames = [];
    const point = (target) => {
      const at = this.#screenPoint(target, view);
      if (at.frame) frames.push(at.frame);
      // All numbers come from the same front window, even at the far
      // end of a drag. A picture point alone belongs to the display.
      if (at.appId && !act.checkList) {
        const listed = this.screenTree;
        act.windowRef = listed.snapshot.windowRef;
        Object.defineProperty(act, "checkList", { value: () => {
          if (this.screenTree !== listed) throw windowChanged();
        } });
      }
      return at;
    };
    if (method === "click" || method === "move" || method === "scroll") {
      const at = point(payload.target);
      act.x = at.x;
      act.y = at.y;
      if (at.appId) act.elementApp = at.appId;
    }
    if (method === "drag") {
      const from = point(payload.from);
      const to = point(payload.to);
      if (from.appId) act.elementApp = from.appId;
      endElementApp = to.appId;
      Object.assign(act, { x: from.x, y: from.y, toX: to.x, toY: to.y });
    }
    this.#screenOptions(act, method, payload);
    const onKeys = method === "typeText" || method === "paste" || method === "pressKey";
    const places = onKeys ? [] : [[act.x, act.y], ...(method === "drag" ? [[act.toX, act.toY]] : [])];
    if (frames.length) {
      act.display = frames[0].display;
      if (frames.length === 2 && !sameDisplay(frames[1].display, act.display)) {
        Object.defineProperty(act, "spansDisplays", { value: true });
      }
      Object.defineProperty(act, "checkView", { value: () => frames.forEach((frame) => view.check(frame, ends)) });
    }
    // Keys go to the app in front, on the display it is on.
    const info = onKeys ? await this.backend.screenInfo() : null;
    act.app = onKeys ? info.front ?? null : await this.backend.screenAppAt({ x: act.x, y: act.y });
    const shownOn = onKeys ? this.#display(info)?.id : frames[0]?.display.id ?? this.screenTree?.display;
    Object.defineProperty(act, "shownOn", { value: shownOn });
    // (What covers it is said with it, and where: the host's own small window can step aside.)
    const uncovered = (element, there) => {
      if (element && there?.id !== element) throw new SkyError("front_changed", "Something else covers that element now. Nothing was done; read the screen again.", { covered: there, places });
    };
    uncovered(act.elementApp, act.app);
    // Every app the act touches, for the rules about particular apps.
    const landsIn = [act.app];
    if (method === "drag") {
      const end = await this.backend.screenAppAt({ x: act.toX, y: act.toY });
      uncovered(endElementApp, end);
      landsIn.push(end);
    }
    // The driver checks the start by itself, where an app is there. A drag can cross apps, a point can lie on the bare desktop, and what is there can change
    // while waiting for the person.
    if (places.length === 2 || (places.length === 1 && !act.app)) {
      const ids = landsIn.map((app) => app?.id);
      Object.defineProperty(act, "checkPlaces", { value: async () => {
        for (const [index, [x, y]] of places.entries()) {
          if ((await this.backend.screenAppAt({ x, y }))?.id === ids[index]) continue;
          throw new SkyError("front_changed", places.length === 2 ? "The app at one end of the drag changed. Nothing was done. Look at the screen again." : "Another app is there now. Nothing was done; look at the screen again.");
        }
      } });
    }
    // A drag into another app touches both, so neither app's own answer is enough.
    if (landsIn.length === 2 && landsIn[1]?.id !== act.app?.id) act.app = null;
    // Kept off the act itself, which is what the driver is sent.
    Object.defineProperty(act, "landsIn", { value: landsIn.filter(Boolean), enumerable: false });
    return act;
  }

  // Sends an act with the person's own mouse and keyboard. The person comes first: while they are using them the
  // act waits a little and then gives up, with nothing done.
  async screen_input(act) {
    const send = async () => {
      if (act.checkPlaces) {
        await act.checkPlaces();
        this.refuseStopped();
      }
      if (act.spansDisplays) {
        const info = await this.backend.screenInfo();
        this.refuseStopped();
        this.screenView().checkLayout(info.displays);
      }
      act.checkView?.();
      act.checkList?.();
      if (act.kind !== "paste") return this.backend.screenInput(act);
      if (act.format === "text" && this.backend.screenPasteText) {
        const { format, ...plain } = act;
        const direct = await this.backend.screenPasteText(plain);
        if (direct) return direct;
        this.refuseStopped();
      }
      return this.#withClipboard(act.text, act.format, async () => ({
        ...await this.backend.screenInput(keyOf(act, { key: this.target === "mac" ? "super+v" : "ctrl+v", duration: 0, paste: true })),
        how: "foreground",
      }));
    };
    const done = await this.unlessPerson(send);
    this.screenTree = null;
    return madeOf(done);
  }

  // Text and keys for an attached app. Where the app takes them in no other way it has to come forward and be typed into with the person's keyboard: the
  // driver says so with nothing in the field changed (`needs_screen`), and does it once the screen is this session's, under its name, for as long as that
  // lasts. What it tried in the background isn't tried again then.
  async #typing(send) {
    const take = this.takeKeyboard?.();
    try {
      return await this.unlessPerson(() => send(take ? "ask" : undefined));
    } catch (error) {
      if (!take || error?.code !== "needs_screen") throw error;
      const { owner, release } = await take(error.details?.display);
      try {
        return await this.unlessPerson(() => send(owner));
      } finally {
        release();
      }
    }
  }

  #onElement(node, send) {
    return numbered(node, this.unlessPerson(send));
  }

  // The person at the keyboard comes first: a driver refuses an act (`person_active`, with nothing sent) while they are
  // using the app it is for. The act waits a little for them to stop and then gives up.
  async unlessPerson(send) {
    let deadline, turn = 0;
    for (;;) {
      this.refuseStopped();
      try {
        return await this.#track(send());
      } catch (error) {
        if (error?.code !== "person_active") throw error;
        if (error.details?.typingInFront && this.backend.typingPause) {
          deadline ??= performance.now() + BACKGROUND_WAIT_MS;
          this.pointer.signal("wait");
          await waitForTyping({ error, deadline, signal: calls.getStore()?.abort?.signal, pause: this.backend.typingPause });
          continue;
        }
        if (turn++ >= PERSON_WAIT_TURNS) throw error;
        this.pointer.signal("wait");
        await this.sleep(PERSON_WAIT_MS);
      }
    }
  }

  async #track(act) {
    this.acting.add(act);
    try {
      return await act;
    } catch (error) {
      // Stopped with a part of it done: its caller reads what the field was left with.
      const call = calls.getStore();
      if (call && typeof error?.details?.holds === "string" &&
          (error.code === "stopped" || (call.stopped && error.code === "not_editable"))) call.left = error.message;
      throw error;
    } finally {
      this.acting.delete(act);
    }
  }

  get currentCallMeta() {
    return calls.getStore()?.meta;
  }

  refuseStopped() {
    refuseStopped();
  }

  /** Once what was already sent when the call was stopped has ended. */
  async actsEnded() {
    await Promise.allSettled([...this.acting]);
  }

  async turnEnded(payload = {}, { releaseKeys = true } = {}) {
    if (payload.hook_event_name !== "js_call_end") this.pointer.end("done");
    this.turnEvents.push({ ...payload, at: this.now() });
    this.heldKeys = [];
    // Keys that couldn't be let go don't keep the person's clipboard from coming back.
    try {
      if (releaseKeys) await this.backend.releaseKeys?.();
    } finally {
      if (this.clipboardDirty) {
        await this.backend.clipboardSet(this.clipboardDirty);
        this.clipboardDirty = null;
      }
    }
    return {
      ok: true,
      hook_event_name: payload.hook_event_name ?? null,
      session_id: payload.session_id ?? null,
      turn_id: payload.turn_id ?? null,
    };
  }

  async #app(query, pointer = false) {
    // An app that was read and has quit since is not opened again by an act: what the act was meant for is gone.
    const wasRead = this.#wasRead(required(query, "app"));
    let app;
    try {
      app = await this.backend.ensureApp(query, { background: true, launch: !wasRead });
    } catch (error) {
      if (pointer && wasRead && ["app_not_running", "app_not_found", "no_window"].includes(error.code)) throw windowChanged();
      throw error;
    }
    this.lastResolvedAppId = app.id;
    this.touchAppId = app.id;
    if (!this.trees.has(app.id)) {
      this.trees.set(app.id, assignStableIds(await this.backend.tree(app), this.#idTable(app.id)));
    }
    app.window = this.trees.get(app.id).window;
    app.windowRef = this.trees.get(app.id).windowRef;
    return app;
  }

  #wasRead(query) {
    const name = String(query).toLowerCase();
    return [...this.readApps.values()].some((app) => (this.trees.has(app.id) || this.pointWindows.has(app.id)) && [app.id, app.path, app.displayName].some((known) => String(known ?? "").toLowerCase() === name));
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
      return this.#windowPoint(app, x, y, app.windowRef);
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
    return this.#windowPoint(app, x, y, app.windowRef);
  }

  #windowPoint(app, x, y, windowRef = this.pointWindows.get(app.id) ?? app.windowRef) {
    const window = windowRef ?? app.window;
    if (!window) throw new SkyError("no_window", `No key window for ${app.id}`);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new SkyError("invalid_argument", "x and y must be numbers");
    if (x < 0 || y < 0 || x >= window.width || y >= window.height) {
      throw new SkyError("out_of_bounds", `Coordinate ${x},${y} is outside ${window.width}x${window.height}`);
    }
    return {
      x,
      y,
      windowRef,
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
    this.refuseStopped();
    if (!this.lastActionAt.delete(appId)) return;
    // Only the first read after an act waits. Count the checks themselves
    // and don't start a further one when the last sleep used up the budget.
    const until = this.now() + SETTLE_CAP_MS;
    for (let waited = 0; waited < SETTLE_CAP_MS && this.now() < until; waited += SETTLE_POLL_MS) {
      let loading;
      try {
        loading = await this.backend.isLoading?.(appId);
      } catch {
        loading = false;
      }
      this.refuseStopped();
      const left = until - this.now();
      if (!loading || left <= 0) return;
      if (!waited) this.pointer.signal("wait");
      await this.sleep(Math.min(SETTLE_POLL_MS, left));
      this.refuseStopped();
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
    if (desktopOperation()?.locked) return this.#lockedState(query, true, true);
    if (desktopOperation()) await checkLogin(this);
    traceJs("captureFresh");
    const app = await this.forgetIfQuit(query) ?? await this.backend.ensureApp(query, { background: true });
    this.resolvedApp = app;
    this.lastResolvedAppId = app.id;
    this.touchAppId = app.id;
    // The picture has its own window reference. Walking a list the caller
    // never sees here would replace the numbers of the last visible read.
    await this.#settle(app.id);
    const shot = await this.#screenshot(app, { window: { width: 1, height: 1 } }, options);
    if (desktopOperation()) await checkLogin(this);
    return shot;
  }

  checkPicture(state, picture) {
    const listed = this.readWindows.get(state);
    const pictured = this.readWindows.get(picture);
    if (listed && pictured && !sameWindow(listed, pictured)) throw windowChanged();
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
    this.refuseStopped();
    if (image?.windowRef && app.pid != null && image.windowRef.pid !== app.pid) throw windowChanged();
    if (image?.bytes && !image.fileWritten) await writeFile(file, image.bytes);
    this.refuseStopped();
    if (image.windowRef) {
      if (snapshot.windowRef && !sameWindow(snapshot.windowRef, image.windowRef)) throw windowChanged();
      this.pointWindows.set(app.id, image.windowRef);
      this.readApps.set(app.id, { id: app.id, path: app.path, displayName: app.displayName });
    }
    const picture = {
      url: pathToFileURL(image?.path ?? file).href,
      width: image.width,
      height: image.height,
    };
    if (image.old) picture.note = oldPicture(image.old);
    if (image.windowRef) this.readWindows.set(picture, image.windowRef);
    return picture;
  }
}

function sameWindow(a, b) {
  return ["pid", "id", "sheet", "width", "height"].every((key) => a[key] === b[key]);
}

function windowChanged() {
  return new SkyError("window_changed", "The window changed or closed. Look again before acting.");
}

function freshScreenshotError(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "Could not capture the window.";
  if (text.includes("CGS_REQUIRE_INIT")) return "CoreGraphics was not initialized (CGS_REQUIRE_INIT).";
  return fitCaptureError(text);
}

const COCOA_EPOCH_MS = Date.UTC(2001, 0, 1);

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

/** A driver counts the elements in its own way. What it says of one is told with the number its caller has. */
async function numbered(node, act) {
  try {
    return await act;
  } catch (error) {
    if (node && error instanceof SkyError) {
      error.message = error.message.replace(/\b(element_index|Element) (\d+)\b/g, (said, word, number) => (Number(number) === driverIndex(node) ? `${word} ${node.index}` : said));
    }
    throw error;
  }
}

export async function createSky(options = {}) {
  const { createBackend } = await import("./backends/index.mjs");
  const backend = options.backend ?? await createBackend(options);
  return new Sky(backend, options);
}
