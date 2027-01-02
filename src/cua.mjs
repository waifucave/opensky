import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { EXTENSION_BROWSER_ID, EXTENSION_BROWSER_NAME, FOREGROUND_ID, FOREGROUND_NAME, KIND_APP, KIND_ASIDE, KIND_BLOCKED, KIND_BUSY, KIND_FOREGROUND, KIND_QUESTION, QUESTIONS_META, accessRequest, blockedText, busyText } from "./access.mjs";
import { EXTENSION_BROWSER_APPS, isBrowser, isOffLimits, noteFor, otherWays, refuseOffLimits } from "./app-rules.mjs";
import { OWN_BROWSER_AS_APP } from "./repl/text.mjs";
import { readChromeProfileName } from "./chrome-profile.mjs";
import { lookOf } from "./look.mjs";
import { checkLogin, desktopCall, desktopOperation, lockedMenu, lockedNotAllowed, lockedRefusal } from "./locked-apps.mjs";
import { SkyError } from "./errors.mjs";
import { pressedText, questionRef, questionRefusal, questionShown, questionsOpen, withAsking } from "./system-question.mjs";
import { appElicitation } from "./repl/elicit.mjs";
import { plainError } from "./repl/model-error.mjs";
import { handleTrustedRpc } from "./repl/services.mjs";
import { BROWSER_ONLY_MESSAGE, HOST_CODEX, HOST_MOSS, MOSS_BROWSER_MESSAGE } from "./repl/moss.mjs";

const FOREGROUND_UNAVAILABLE = "Foreground mode is not available here: this host cannot ask the person for it. Attach to an app with cua.getApp(name) instead.";
const SCREEN_ACTS = new Map([
  ["click", "click"], ["move", "move"], ["drag", "drag"], ["scroll", "scroll"],
  ["typeText", "type_text"], ["pressKey", "press_key"], ["paste", "paste"],
]);

const SCREEN_AIMED = new Set(["click", "move", "drag", "scroll"]);

// Why a browser of the person's can't be used now, for the host's card.
const BLOCKED_WHY = new Map([
  ["access_refused", "refused"], ["permission_missing", "permissions"], ["driver_unavailable", "permissions"],
  ["apps_unavailable", "unavailable"], ["wayland_session", "unavailable"], ["no_display", "unavailable"], ["input_unavailable", "unavailable"], ["app_unreadable", "reopen"],
]);

/** How long an act or a picture waits for the host's word about its own small window. */
const ASIDE_WAIT_MS = 3_000;

const ELICIT_UNAVAILABLE = "nodeRepl.createElicitation is unavailable because the MCP client does not support form elicitation";

/** What the agent reads after a click or a drag that went to the app as mouse events and changed nothing in its window. `bare`: the app lists nothing to press
 *  there either, and no such click of this session was seen to change anything in it. Then another way is the one to take, once the first is known to have missed:
 *  the same press as to the active app, where the system has that (`active`), and then the real mouse. */
export function unansweredAct(what, screen, bare = null, active = false) {
  if (bare && screen) {
    const said = `The ${what} was sent in the background. Within a second, nothing in its window changed at that place, and the app lists nothing to press there.`;
    const attach = `attach the window in the foreground: \`const win = await cua.screen.attach(${JSON.stringify(bare)})\`, which uses the person's own mouse and has its own card.`;
    if (active) return `${said} It may take presses only while it is the active app, or only from the real mouse. Check first whether it arrived. If not, give the ${what} \`{ asActive: true }\`: it goes out as to the active app, with the window still behind. If that misses too, ${attach}`;
    return `${said} It may take presses only from the real mouse. Check first whether it arrived; before repeating it, ${attach}`;
  }
  return `The ${what} was sent. Within a second, nothing in its window changed enough to confirm the result. Check before repeating it.`
    + (screen ? " If the app needs foreground input, `cua.screen.attach(name)` works in its window with the person's own mouse and its own card." : "");
}

/** When an app is opened again in which a press in the background changed nothing. */
export function missedBefore(name, active = false) {
  return `An earlier press in the background changed nothing in ${name}, which lists nothing to press there. If it didn't arrive, ${active ? "press with `{ asActive: true }`, or " : ""}begin in the foreground on its window: \`const win = await cua.screen.attach(${JSON.stringify(name)})\`, with the person's own mouse and its own card.`;
}

/** What the agent reads after a press that went out as to the active app. That it was sent is all the system tells; what the window showed is said beside it. */
export function asActiveAnswer(what, name, { asActive, changed, gaveBack, wentThere }, screen) {
  if (asActive === "stopped") return "";
  const said = asActive === "front" ? [`${name} was in front already, so this was an ordinary ${what}.`] : [`The ${what} was sent as to the active app, with the window of ${name} still behind.`];
  if (changed === true) said.push("The window changed there.");
  else if (changed === false) {
    said.push("Within a second, nothing in the window changed there. That doesn't tell whether it arrived: check before repeating it.");
    if (screen) said.push(`If it missed, the app may take presses only from the real mouse: \`cua.screen.attach(${JSON.stringify(name)})\`, with the person's own mouse and its own card.`);
  } else said.push("Whether it arrived can't be told from here: look.");
  if (wentThere) said.push(`${name} is in front now: the person seems to have gone there themselves.`);
  return [...said, ...gaveBackWords(name, gaveBack)].join(" ");
}

function gaveBackWords(name, gaveBack) {
  if (gaveBack === true) return [`${name} came forward or took the keyboard by itself, and the person was given their window back at once. What they typed in between can have gone to ${name}.`];
  if (gaveBack === false) return [`${name} came forward or took the keyboard by itself, and the person's window could not be given back. Tell them, and don't press ${name} this way again.`];
  return [];
}

const SCREEN_INSTEAD = " `cua.screen.attach(name)` is the other way: it works in the app's window with the person's own mouse and has its own card.";

function finitePair(value, label) {
  if (!Array.isArray(value) || !Number.isFinite(value[0]) || !Number.isFinite(value[1])) {
    throw new Error(`${label} must include finite x and y coordinates`);
  }
  return { x: value[0], y: value[1] };
}

// A call on a tab that names no place, or no text, would go to the page as nothing at all and come back as if it had worked.
function checkTabCall(method, payload) {
  const wrong = (says) => { throw new Error(`${says} Nothing was done.`); };
  const target = payload?.target;
  if (method === "click" && !(typeof target?.selector === "string" && target.selector) && !Number.isInteger(target?.element_index) && !(Number.isFinite(target?.x) && Number.isFinite(target?.y))) {
    wrong("click takes { selector }, an element's number from the last snapshot, or { x, y }.");
  }
  if (method === "type" && typeof payload.text !== "string" && typeof payload.text !== "number") wrong("type takes the text first: type(text, { selector }).");
  if (method === "paste" || method === "typeText") {
    if (typeof payload.text !== "string" || (payload.elementIndex != null && !Number.isInteger(payload.elementIndex))) wrong(`${method} takes the element's number first, then the text. type(text, { selector }) takes the text first.`);
  }
  // (A click to give it the focus would press a button by itself.)
  if (method === "pressKey" && payload.elementIndex != null) wrong("A key goes to what has the focus: click a field first, then press(key).");
  if (method === "scroll" && (payload == null || typeof payload !== "object")) wrong("scroll takes an object, such as { deltaY: 600 }.");
  if (method === "wait" && typeof payload !== "number" && (payload == null || typeof payload !== "object")) wrong("wait takes { selector } or { ms }.");
}

async function readShot(screenshot) {
  if (!screenshot?.url) {
    throw new Error(screenshot?.error || "Could not capture the window.");
  }
  const bytes = await readFile(fileURLToPath(screenshot.url));
  const mimeType = screenshot.url.endsWith(".png") ? "image/png" : "image/jpeg";
  return { bytes: new Uint8Array(bytes), mimeType, url: screenshot.url, ...(screenshot.note ? { note: screenshot.note } : {}) };
}

/** A picture as it goes out, what has to be known of it first. That is said also where the script keeps the picture to itself. */
const sent = ({ note, ...image }, emit) => [...(note ? [{ type: "text", text: `${note}\n` }] : []), ...(emit === false ? [] : [{ type: "image", ...image }])];

export function createDispatch(sky, hooks = {}) {
  const extensionInstanceId = randomUUID();
  const discoveredProfile = readChromeProfileName();
  const tabs = new Map();
  let tabSeq = 0;
  const browsers = new Map();
  const moss = hooks.host === HOST_MOSS;
  // MOSS mode reaches the browser only through the host's attach (session.mjs wires `openBrowser` to the
  // browser runtime's extension attach). Without a provider the old refusal stands, unchanged.
  const mossBrowser = moss && typeof hooks.openBrowser === "function";
  // The way through the browser's extension, where the host has it. Without it the person's browser is an app like any other.
  const extensionWay = hooks.extension !== false;
  /** Whether it is connected now; a host that doesn't watch the connection finds out by using it. */
  const connected = () => typeof hooks.extensionConnected !== "function" || hooks.extensionConnected();
  const browserSessions = new Map();
  /** What an app was called, by the name a caller used for it. */
  const met = new Map();
  /** For a session and an app: whether a background press that nothing in its list took was ever seen to change something there. */
  const pressed = new Map();

  // An attached app that takes text or a key in no other way comes forward and has the person's keyboard: the screen is this call's own for that long.
  sky.takeKeyboard = () => (hooks.signs?.() ? async (display) => {
    // The app may have asked for the keyboard long after the original card.
    if (desktopOperation()) await beforeClaim();
    const release = hooks.holdKeyboard();
    try {
      return { owner: await claimScreen(display), release };
    } catch (error) {
      release();
      throw error;
    }
  } : null);

  // Whether the session of this call may ask for the answer to a question of the system: the host says so with the call.
  sky.asksQuestions = () => accessNow() != null && hooks.hostTakes?.(KIND_QUESTION) === true && sky.currentCallMeta?.[QUESTIONS_META] === true && typeof sky.backend.answerQuestion === "function";

  async function openBrowserSession(name) {
    if (!browserSessions.has(name)) browserSessions.set(name, await hooks.openBrowser(name));
    return browserSessions.get(name);
  }

  async function approve(query, action, options = {}) {
    const access = accessNow();
    if (access) {
      // One identifier per app, however the caller spelled it, and nothing is opened before the answer.
      const known = await sky.identifyApp(query);
      if (!known) throw new Error(`Invalid app: ${query}`);
      refuseOffLimits(known);
      for (const name of [query, known.id, known.path]) if (name) met.set(String(name), known);
      const op = desktopOperation();
      const menu = lockedMenu(sky, known, action);
      const locked = op?.locked && (action === "get_app_state" || Boolean(menu));
      try {
        await access.need({ kind: KIND_APP, id: known.id, name: known.displayName, system: sky.target, action, session: callerKey(), note: noteFor(known), also: otherWays(known), locked });
      } catch (error) {
        if (op?.locked && error.code === "access_refused") throw lockedNotAllowed();
        throw error;
      }
      sky.refuseStopped();
      if (op?.locked) {
        if (!locked) throw lockedRefusal();
        op.app = known;
        op.menu = menu;
      }
      return known;
    }
    const found = await sky.lookupApp(query, { allowCache: options.allowCache === true });
    if (!found) throw new Error(`Invalid app: ${query}`);
    refuseOffLimits(found);
    if (moss) met.set(String(query), found);
    // A MOSS host that does not ask for access decides before the call arrives; nothing is asked here.
    if (moss) {
      if (desktopOperation()?.locked) throw new Error("The host must allow access before an app can be used while the Mac is locked.");
      return found;
    }
    const params = appElicitation({
      action,
      appId: found.id,
      appName: found.displayName || query,
      meta: sky.currentCallMeta,
    });
    if (typeof hooks.ask === "function") {
      await hooks.ask(params);
      return found;
    }
    if (typeof hooks.elicit !== "function") throw new Error(ELICIT_UNAVAILABLE);
    const allowed = await hooks.elicit(params);
    if (allowed === false) throw new Error(`The user declined OpenSky for "${found.displayName || query}".`);
    return found;
  }

  // The host's permission interface (access.mjs), or null when this host does not ask for access.
  function accessNow() {
    return typeof hooks.access === "function" ? hooks.access() : null;
  }

  // The person's own browser asks like an app does. MOSS's built-in browser has its own rules and is not asked for.
  async function askBrowser(browserId, action) {
    const access = accessNow();
    if (access && browserId === "extension") await access.need({ kind: KIND_APP, id: EXTENSION_BROWSER_ID, name: EXTENSION_BROWSER_NAME, system: sky.target, action, session: callerKey(), also: EXTENSION_BROWSER_APPS });
    sky.refuseStopped();
  }

  /**
   * The words for an act that did not go through because of the person or this computer, with the host told of it where it
   * takes that: they are using the app now, or their browser can't be used here. Any other error is passed on as it is.
   */
  async function told(error, query) {
    const access = accessNow();
    if (!access) return error;
    const known = query === FOREGROUND_ID ? { id: FOREGROUND_ID, displayName: "their mouse and keyboard" } : met.get(String(query ?? "")) ?? { displayName: String(query ?? "") };
    const fields = { id: known.id ?? known.displayName, name: known.displayName, system: sky.target, action: "", session: callerKey() };
    const said = (text) => Object.assign(new Error(text), { code: error.code });
    if (error?.code === "person_active" && fields.session && hooks.hostTakes?.(KIND_BUSY) && typeof sky.backend.personIdle === "function") {
      if (await access.say({ ...fields, kind: KIND_BUSY }) !== "allow") return error;
      hooks.whenFree?.(fields);
      return said(busyText(known.displayName));
    }
    const why = BLOCKED_WHY.get(error?.code);
    if (!why || !isBrowser(known) || !hooks.hostTakes?.(KIND_BLOCKED)) return error;
    const answer = await access.say({ ...fields, kind: KIND_BLOCKED, why });
    return answer === "refuse" ? error : said(blockedText(answer, known.displayName));
  }

  // The app the person answered about is the app the call goes to: a path keeps naming that copy, and any other
  // spelling becomes the identifier the answer was given for.
  function answered(found, query) {
    if (!accessNow()) return query;
    return String(query).startsWith("/") && found.path ? found.path : found.id;
  }

  function noteApp(appId) {
    hooks.noteApp?.(appId);
  }

  function noteBrowser(browserId) {
    hooks.noteBrowser?.(browserId);
  }

  // MOSS serves every session from this one process (one channel per plugin server, the caller per
  // request): the calling session rides each js call as `_meta["moss/session"]`, and a tab belongs to
  // the session that opened it. Another session's tab is answered exactly as a tab that does not exist.
  // A call with no session key (a library caller, Codex mode) owns nothing and is refused nothing.
  function callerKey() {
    const meta = sky.currentCallMeta;
    const value = meta && typeof meta === "object" ? meta["moss/session"] : undefined;
    return typeof value === "string" && value ? value : null;
  }

  function ownsTab(tab) {
    const caller = callerKey();
    return tab.owner == null || caller == null || tab.owner === caller;
  }

  async function listApps() {
    if (hooks.browserOnly === true) return [];
    const apps = await sky.list_apps();
    return apps.map((app) => ({
      displayName: app.displayName,
      id: app.id,
      isRunning: Boolean(app.isRunning),
      lastUsedDate: typeof app.lastUsedDate === "number" ? app.lastUsedDate : null,
      useCount: app.useCount == null ? null : app.useCount,
    }));
  }

  async function listBrowsers() {
    if (moss && !mossBrowser) return [];
    return reachable().map((browser) => publicBrowser(browser));
  }

  // The person's own browser is one of them only while its extension is connected.
  function reachable() {
    return [...browsers.values()].filter((browser) => browser.id !== "extension" || connected());
  }

  function publicBrowser(browser, withTabs = false) {
    const row = {
      family: browser.family,
      id: browser.id,
      metadata: { extensionInstanceId: browser.metadata?.extensionInstanceId },
      name: browser.name,
      profileName: browser.profileName || discoveredProfile,
      type: browser.type,
    };
    if (withTabs) row.tabs = mossBrowser
      ? [...tabs.values()].filter((tab) => tab.browserId === browser.id && ownsTab(tab)).map(publicTab)
      : [];
    return row;
  }

  function publicTab(tab) {
    if (!tab) return null;
    return { id: tab.id, browserId: tab.browserId, url: tab.url, title: tab.title };
  }

  function refuseBrowser() {
    if (moss && !mossBrowser) throw new Error(MOSS_BROWSER_MESSAGE);
  }

  async function ensureBrowser(id) {
    if (mossBrowser) {
      let wanted = id == null || id === "" ? "builtin" : String(id);
      // "1" was the stub browser's id; in MOSS mode it names the default attach, MOSS's built-in browser.
      if (wanted === "1") wanted = "builtin";
      const browser = browsers.get(wanted);
      if (!browser || (wanted === "extension" && !connected())) throw new Error(`There is no browser "${id}" here. ${OWN_BROWSER_AS_APP}`);
      noteBrowser(browser.id);
      return browser;
    }
    refuseBrowser();
    const browser = browsers.get(String(id));
    if (!browser) throw new Error(`Browser is not available: ${id}`);
    noteBrowser(browser.id);
    return browser;
  }

  function refreshTab(tab) {
    const info = tab.page?.info?.();
    if (info) {
      if (typeof info.url === "string") tab.url = info.url;
      if (typeof info.title === "string") tab.title = info.title;
    }
    return tab;
  }

  function attachExtensionBrowser(pageFactory, info = {}) {
    const id = String(info.id ?? "1");
    const browser = {
      id,
      family: info.family ?? "chrome",
      name: info.name ?? "Chrome",
      profileName: info.profileName ?? "",
      type: info.type ?? "extension",
      metadata: info.metadata ?? { extensionInstanceId: info.extensionInstanceId ?? extensionInstanceId },
      tabIds: [],
      pageFactory,
    };
    browsers.set(id, browser);
    return browser;
  }

  if (mossBrowser && !browsers.has("builtin")) {
    if (extensionWay) browsers.set("extension", {
      id: "extension",
      family: "chrome",
      name: "The person's own browser",
      profileName: discoveredProfile,
      type: "extension",
      metadata: { extensionInstanceId },
      tabIds: [],
      pageFactory: null,
    });
    browsers.set("builtin", {
      id: "builtin",
      family: "moss",
      name: "MOSS browser",
      profileName: "",
      type: "builtin",
      metadata: { extensionInstanceId },
      tabIds: [],
      pageFactory: null,
    });
  }

  if (!moss && !browsers.has("1")) {
    browsers.set("1", {
      id: "1",
      family: "chrome",
      name: "Chrome",
      profileName: discoveredProfile,
      type: "extension",
      metadata: { extensionInstanceId },
      tabIds: [],
      pageFactory: null,
    });
  }

  async function createTab(browserId, url) {
    const browser = await ensureBrowser(browserId);
    // Whether it is connected is known before the person is asked: a card for a browser that can't be reached helps nobody.
    if (mossBrowser && browser.id === "extension") await openBrowserSession(browser.id);
    await askBrowser(browser.id, "open_tab");
    const id = hooks.nextTabId?.() ?? `tab-${++tabSeq}`;
    let page = null, failed = null;
    if (mossBrowser && (browser.id === "extension" || browser.id === "builtin")) {
      const session = await openBrowserSession(browser.id);
      sky.refuseStopped();
      page = await session.tabs.new();
      if (url && url !== "about:blank" && typeof page.goto === "function") {
        sky.refuseStopped();
        try { await page.goto(url); } catch (error) { failed = error; }
      }
    } else if (typeof browser.pageFactory === "function") {
      page = await browser.pageFactory(url);
    }
    const tab = {
      id,
      browserId: browser.id,
      owner: callerKey(),
      url: typeof page?.url === "string" ? page.url : (url ?? "about:blank"),
      title: typeof page?.title === "string" ? page.title : "",
      page,
      deliverable: false,
      handoff: false,
    };
    refreshTab(tab);
    tabs.set(id, tab);
    browser.tabIds.push(id);
    noteBrowser(browser.id);
    // The tab is open and the session's own, also where its page didn't come: a second try needs no second tab.
    if (failed) throw Object.assign(new Error(`${failed.message} The tab is open: \`await cua.getTab("${id}")\`.`), { code: failed.code });
    return tab;
  }

  // Tabs the builtin attach still holds from before a js_reset or a restart of this process are
  // adopted into this session's list on first ask, so a half-done form can be come back to.
  async function ensureBuiltinTabs() {
    if (!mossBrowser || !browserSessions.has("builtin")) return;
    const sess = browserSessions.get("builtin");
    if (typeof sess?.tabById !== "function" || typeof sess?.tabs?.list !== "function") return;
    let infos;
    try { infos = await sess.tabs.list(); } catch { return; }
    for (const info of infos ?? []) {
      const key = String(info.tabKey ?? info.id ?? "");
      if (!key) continue;
      const wrapper = sess.tabById(key);
      if (!wrapper || [...tabs.values()].some((tab) => tab.page === wrapper)) continue;
      const id = hooks.nextTabId?.() ?? `tab-${++tabSeq}`;
      const tab = {
        id,
        browserId: "builtin",
        owner: callerKey(),
        url: typeof info.url === "string" ? info.url : "about:blank",
        title: typeof info.title === "string" ? info.title : "",
        page: wrapper,
        deliverable: false,
        handoff: false,
      };
      refreshTab(tab);
      tabs.set(id, tab);
      browsers.get("builtin")?.tabIds.push(id);
    }
  }

  function requireTab(ref) {
    const id = typeof ref === "string" ? ref : ref?.id ?? ref?.tabId;
    const found = id ? tabs.get(String(id)) : null;
    const tab = found && ownsTab(found) ? found : null;
    if (!tab) throw new Error(mossBrowser ? `Tab not found: ${id}. cua.listTabs() lists this session's tabs.` : "Tab not found in browser 1.");
    noteBrowser(tab.browserId);
    return tab;
  }

  async function appState(app, options = {}) {
    if (options.approve !== false) {
      const found = await approve(app, options.action || "get_app_state");
      await hooks.useApps?.([found.id], "read");
      app = answered(found, app);
    }
    sky.touchAppId = null;
    try {
      const state = await sky.get_app_state({
        app,
        disableDiff: Boolean(options.disableDiffing),
        offset: options.offset,
        showBounds: Boolean(options.showBounds),
        capture: options.capture,
        unpark: options.unpark,
        hold: options.hold === true,
      });
      noteApp(sky.touchAppId || sky.lastResolvedAppId || app);
      return state;
    } catch (error) {
      if (sky.touchAppId) noteApp(sky.touchAppId);
      throw plainError(error, app);
    }
  }

  async function shotFor(app, approveShot = true) {
    const state = await appState(app, { capture: true, approve: approveShot });
    const image = await readShot(state.screenshot);
    return { state, image };
  }

  async function callSky(method, args, query, approved = false, { look = false } = {}) {
    // With a host that asks, every call asks: the host answers at once when it already knows.
    if (args?.app) {
      const found = !approved || accessNow() ? await approve(args.app, method) : met.get(String(args.app));
      const op = desktopOperation();
      await hooks.useApps?.([found?.id ?? args.app], op?.menu ? "menu" : "act");
      if (op) {
        await checkLogin(sky);
        if (op.locked && !op.menu) throw lockedRefusal();
        if (!op.locked && sky.needsFreshRead.has(found?.id ?? args.app)) throw new Error("The lock state changed. Read the app again before acting.");
      }
      if (found) args = { ...args, app: answered(found, args.app) };
    }
    sky.touchAppId = null;
    try {
      const value = await sky[method](args, { look: look && hooks.host !== HOST_CODEX });
      if (args?.app) hooks.acted?.(callerKey(), met.get(String(args.app))?.id ?? args.app);
      if (args?.app) noteApp(sky.touchAppId || sky.lastResolvedAppId || args.app);
      return value;
    } catch (error) {
      if (sky.touchAppId) noteApp(sky.touchAppId);
      throw refusedAct(plainError(error, query ?? args?.app));
    }
  }

  return {
    attachExtensionBrowser(...rest) {
      refuseBrowser();
      return attachExtensionBrowser(...rest);
    },
    async dispatch(name, args = {}) {
      try {
        const invoke = () => sky.pointer.run(sky, name, args, () => run(name, args));
        const result = await (moss && !hooks.browserOnly ? desktopCall(sky, name, args, invoke) : invoke());
        if (hooks.hostTakes?.("look")) {
          const look = lookOf(sky, name, args, result);
          if (look) hooks.looked?.(callerKey(), look);
        }
        return result;
      } catch (error) {
        if (error?.code === "off_limits" && sky.asksQuestions()) error.message = withAsking(error.message, await sky.backend.systemQuestions().catch(() => []));
        const app = { getApp: args.target, app: args.appId, computer: args.payload?.app, screen: FOREGROUND_ID }[name];
        if (app == null) throw error;
        throw await told(error, app);
      }
    },
  };

  async function run(name, args) {
    if (hooks.browserOnly === true && (name === "app" || name === "computer" || name === "getApp" || name === "screen" || name === "question")) {
      throw new Error(BROWSER_ONLY_MESSAGE);
    }
    if (name === "listApps" || name === "list_apps") return { value: await listApps() };
    if (name === "getState") {
      const apps = await listApps();
      await ensureBuiltinTabs();
      const listed = moss && !mossBrowser ? [] : reachable().map((browser) => publicBrowser(browser, true));
      for (const browser of listed) noteBrowser(browser.id);
      return { value: { apps, browsers: listed } };
    }
    if (name === "getApp") {
      const state = await appState(args.target, { capture: false, hold: true });
      noteApp(sky.lastResolvedAppId || args.target);
      return {
        value: { appId: args.target, path: state.app, text: state.text },
        emits: [...openingNote(args.target), { type: "text", text: state.text }],
      };
    }
    if (name === "app") return appCall(args);
    if (name === "computer") return computerCall(args);
    if (name === "screen") return screenCall(args);
    if (name === "question") return questionCall(args);
    if (name === "listBrowsers") return { value: await listBrowsers() };
    if (name === "getBrowser") {
      const browser = await ensureBrowser(args.id);
      return { value: publicBrowser(browser) };
    }
    if (name === "createBrowserTab") {
      const tab = await createTab(args.browserId, args.url);
      refreshTab(tab);
      const emits = [];
      if (typeof tab.page?.snapshot === "function") {
        try {
          const snapshot = await tab.page.snapshot();
          if (typeof snapshot === "string" && snapshot) emits.push({ type: "text", text: snapshot });
        } catch { /* the tab still opened; the model can snapshot it itself */ }
      }
      return { value: { id: tab.id, browserId: tab.browserId, url: tab.url, title: tab.title }, emits };
    }
    if (name === "getTab") {
      refuseBrowser();
      const tab = refreshTab(requireTab(args.ref));
      return { value: { id: tab.id, browserId: tab.browserId, url: tab.url, title: tab.title } };
    }
    if (name === "listTabs") {
      if (moss && !mossBrowser) return { value: [] };
      await ensureBuiltinTabs();
      return { value: [...tabs.values()].filter(ownsTab).map((tab) => publicTab(refreshTab(tab))) };
    }
    if (name === "tab") {
      refuseBrowser();
      return tabCall(args);
    }
    if (name === "rpc") {
      if (moss && args.service === "browser") throw new Error(MOSS_BROWSER_MESSAGE);
      try {
        const value = await handleTrustedRpc(sky, args.service, args.request);
        return { value: value ?? null };
      } catch (error) {
        throw plainError(error);
      }
    }
    throw new Error(`Unknown cua call ${name}`);
  }

  // An attached app never uses the person's mouse: where that leaves no way, the other one is named and the agent chooses.
  function refusedAct(error) {
    if (error.code === "no_background_way" && accessNow() != null) error.message += SCREEN_INSTEAD;
    return error;
  }

  /** Whether the agent can go to one window with the person's own mouse. */
  function byHand() { return accessNow() != null && typeof sky.backend.screenWindow === "function"; }
  function pressKey(app) { return JSON.stringify([callerKey(), app.id]); }

  // Said before the first press, beside the list and not in it.
  function openingNote(query) {
    const app = met.get(String(query));
    if (!app || hooks.host === HOST_CODEX || desktopOperation()?.locked) return [];
    const text = pressed.get(pressKey(app)) === false && byHand() ? missedBefore(app.displayName, sky.backend.asActive === true) : null;
    return text ? [{ type: "text", text: `${text}\n` }] : [];
  }

  function answeredAct(what, seen, query) {
    const app = met.get(String(query));
    const says = (text) => (text ? { value: null, emits: [{ type: "text", text }] } : { value: null });
    // That the person had to be given something back is said to every host.
    if (hooks.host === HOST_CODEX) return says(gaveBackWords(app?.displayName ?? String(query), seen?.gaveBack).join(" "));
    if (seen?.asActive) return says(asActiveAnswer(what, app?.displayName ?? String(query), seen, byHand()));
    if (app && seen?.bare) {
      // One that was seen to take such a press is never said to take none.
      const key = pressKey(app), took = pressed.get(key) === true || seen.changed === true;
      if (took || seen.changed === false) pressed.set(key, took);
      if (pressed.size > 200) pressed.delete(pressed.keys().next().value);
    }
    const bare = app && seen?.bare && pressed.get(pressKey(app)) === false && byHand() ? app.displayName : null;
    return seen?.changed === false ? says(unansweredAct(what, accessNow() != null, bare, sky.backend.asActive === true)) : { value: null };
  }

  // The app made something else of the text: said once, with what the field holds, so that nobody types it again.
  function typed(done) {
    const notes = (done?.notes ?? []).map((text) => ({ type: "text", text }));
    if (done?.holds == null) return { value: null, ...(notes.length ? { emits: notes } : {}) };
    const value = done.holds;
    const shown = value.slice(0, 300).replace(/[\uD800-\uDBFF]$/, "");
    const note = value.length > shown.length ? ` [${value.length - shown.length} of ${value.length} characters omitted. Read the field again.]` : "";
    return { value: null, emits: [{ type: "text", text: `The app changed the text. The field holds ${JSON.stringify(shown)} now.${note}` }, ...notes] };
  }

  async function appCall(args) {
    let app = args.appId;
    const method = args.method;
    const payload = args.payload ?? {};
    if (method === "approve") {
      // The act that follows asks for itself, once its arguments are known to be good.
      if (accessNow()) return { value: null };
      const found = await approve(app, payload.action || "click");
      noteApp(found.id);
      return { value: null };
    }
    if (method === "getAXState") {
      const state = await appState(app, { capture: false, disableDiffing: payload.disableDiffing, offset: payload.offset, action: "get_app_state", hold: false });
      const emits = payload.emit === false ? [] : [{ type: "text", text: state.text }];
      return { value: state.text, emits };
    }
    if (method === "getScreenshot") {
      const found = await approve(app, "get_app_state", { allowCache: true });
      await hooks.useApps?.([found.id], "picture");
      app = answered(found, app);
      const shot = await sky.captureFresh(app, { count: false });
      if (shot?.skip) return { value: null, emits: [] };
      noteApp(sky.lastResolvedAppId || app);
      const image = await readShot(shot);
      const emits = sent(image, payload.emit);
      return { value: image, emits };
    }
    if (method === "getAXStateAndScreenshot") {
      if (desktopOperation()?.locked) {
        const state = await appState(app, { capture: true });
        const image = await readShot(state.screenshot);
        const emits = [...(payload.emit === false ? [] : [{ type: "text", text: state.text }]), ...sent(image, payload.emit)];
        return { value: { state: state.text, screenshot: image }, emits };
      }
      const found = await approve(app, "get_app_state");
      await hooks.useApps?.([found.id], "read");
      app = answered(found, app);
      const shot = await sky.captureFresh(app);
      if (shot?.skip) {
        const state = await appState(app, { capture: false, disableDiffing: payload.disableDiffing, approve: false, action: "get_app_state" });
        noteApp(sky.lastResolvedAppId || app);
        const emits = payload.emit === false ? [] : [{ type: "text", text: state.text }];
        return { value: { state: state.text, screenshot: null }, emits };
      }
      const image = await readShot(shot);
      const state = await appState(app, { capture: false, disableDiffing: payload.disableDiffing, approve: false, action: "get_app_state" });
      sky.checkPicture(state, shot);
      noteApp(sky.lastResolvedAppId || app);
      const emits = [...(payload.emit === false ? [] : [{ type: "text", text: state.text }]), ...sent(image, payload.emit)];
      return { value: { state: state.text, screenshot: image }, emits };
    }
    if (method === "click" || method === "drag") {
      // Only a call that reports the observation should wait for it.
      return answeredAct(method, await callSky(method, { app, ...payload }, app, true, { look: true }), app);
    }
    if (method === "scroll") {
      await callSky("scroll", { app, ...payload }, app, true);
      return { value: null };
    }
    if (method === "selectText") {
      await callSky("select_text", { app, ...payload }, app, true);
      return { value: null };
    }
    if (method === "setValue") return typed(await callSky("set_value", { app, ...payload }, app, true));
    if (method === "paste") return typed(await callSky("paste", { app, ...payload }, app, true));
    if (method === "pressKey") return typed(await callSky("press_key", { app, ...payload }, app, true));
    if (method === "typeText") {
      // Known before the field is clicked: a call that can't type does nothing at all.
      if (typeof payload.text !== "string") throw plainError(new SkyError("missing_argument", "text is required"));
      if (payload.element_index != null) await callSky("click", { app, element_index: payload.element_index }, app, true);
      return typed(await callSky("type_text", { app, text: payload.text }, app, true));
    }
    if (method === "performSecondaryAction") {
      await callSky("perform_secondary_action", { app, ...payload }, app, true);
      return { value: null };
    }
    throw new Error(`Unknown app method ${method}`);
  }

  // Foreground mode: the person's own mouse and keyboard, in whatever is on the screen, with no app attached.
  async function askForeground(action, app) {
    const access = accessNow();
    if (access) {
      await access.need({
        kind: KIND_FOREGROUND, id: FOREGROUND_ID, name: FOREGROUND_NAME, system: sky.target, action, session: callerKey(),
        app: app ? { id: app.id, name: app.displayName } : null, note: app ? noteFor(app) : null, also: app ? otherWays(app) : null,
      });
      if (desktopOperation()?.locked) throw lockedRefusal();
      await checkLogin(sky);
      return;
    }
    if (moss || typeof hooks.elicit !== "function") throw new Error(FOREGROUND_UNAVAILABLE);
    const allowed = await hooks.elicit(appElicitation({ action, appId: FOREGROUND_ID, appName: FOREGROUND_NAME, meta: sky.currentCallMeta }));
    if (allowed === false) throw new Error("The user declined foreground use.");
  }

  // The host's own small window over the screen, where it says that it may have one: moved off the points an act is for, and left out of a picture. A
  // host that doesn't answer has none.
  async function hostWindow(action, points) {
    if (!accessNow() || !hooks.hostTakes?.(KIND_ASIDE)) return { there: false, window: null };
    const asked = accessRequest({ kind: KIND_ASIDE, id: FOREGROUND_ID, name: FOREGROUND_NAME, system: sky.target, action, session: callerKey(), points });
    let timer = null;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ASIDE_WAIT_MS); });
    const answer = await Promise.race([Promise.resolve(hooks.askAside?.(asked)).catch(() => null), late]);
    clearTimeout(timer);
    return answer ?? { there: false, window: null };
  }

  async function beforeClaim() {
    if (desktopOperation()?.locked) throw lockedRefusal();
    await checkLogin(sky);
  }

  // The host may have taken time over the card, and the driver over the sign.
  // No real input until it confirmed this owner in the same unlocked session.
  async function claimScreen(display) {
    if (!hooks.signs?.()) return undefined;
    const owner = await hooks.claimScreen(display);
    if (desktopOperation()) await checkLogin(sky);
    return owner;
  }

  // A question of the system: which are open, or a wish for the answer to one. The host shows the person a card, or has said that this session answers such
  // questions itself; then the button it names is pressed, once. A script has no other way to one.
  async function questionCall({ ref, wants, why }) {
    if (typeof sky.backend.systemQuestions !== "function") throw new Error("Questions of the system can't be read here. Only the person answers them.");
    const open = await sky.backend.systemQuestions(), asks = sky.asksQuestions();
    const say = (text) => ({ value: text, emits: [{ type: "text", text: `${text}\n` }] });
    if (ref == null) return say(open.length ? questionsOpen(open, () => "is open", asks).trim() : "No question of the system is open.");
    const question = open.find((one) => questionRef(one) === String(ref));
    if (!question) throw new Error(`That question is no longer open, or asks something else now. Nothing was done.${questionsOpen(open, () => "is open", asks)}`);
    if (!asks) throw new Error(questionRefusal(question));
    if (!question.may) throw new Error(`${questionRefusal(question)} This one is answered at the computer itself.`);
    if (!question.buttons.includes(wants)) throw new Error(`wants takes one of its buttons: ${question.buttons.map((one) => JSON.stringify(one)).join(", ")}. Nothing was done.`);
    if (typeof why !== "string" || !why.trim()) throw new Error("why takes one sentence for the person: what you need the answer for. Nothing was done.");
    sky.refuseStopped();
    const answer = await hooks.askQuestion(accessRequest({
      kind: KIND_QUESTION, id: "system-question", name: "a question of the system", system: sky.target, action: "answer_question", session: callerKey(),
      question: questionShown(question), wants, why: why.trim().replace(/\s+/g, " "),
    }));
    sky.refuseStopped();
    if (answer.press) return say(pressedText(question, wants, await sky.backend.answerQuestion({ ...questionShown(question), button: wants })));
    if (answer.say) return say(answer.say);
    throw new Error(questionRefusal(question));
  }

  async function screenCall(args) {
    const method = args.method;
    const payload = args.payload ?? {};
    if (typeof sky.backend.screenInfo !== "function") throw new Error(`Foreground mode is not available on this system (${sky.target}).`);
    const session = callerKey();
    const view = sky.screenView(session);
    if (method === "attach" || method === "detach" || payload.attached != null) {
      try { return await windowCall(method, payload, view); } catch (error) {
        // (No answer yet is none against the window: it is there for the next try.)
        if (method === "getScreenshot" && error?.code === "access_refused") sky.endScreen(session, "access ended");
        throw plainError(error);
      }
    }
    const revision = view.revision, ends = view.ends;
    // A look that took its time names nobody when the host has ended this use of the screen meanwhile.
    const looked = async () => {
      if (desktopOperation()) await beforeClaim();
      view.checkUse(ends);
      await claimScreen(sky.screenDisplay);
    };
    try {
      if (method === "getState") {
        const front = await sky.screenFront();
        // With a question of the system in front, the rest of the screen still is the agent's to read.
        const asks = Boolean(front?.question) && isOffLimits(front);
        if (front && !asks) refuseOffLimits(front);
        await askForeground("get_screen_state", asks ? null : front);
        if (front && !asks) await hooks.useApps?.([front.id], "read");
        sky.refuseStopped();
        const state = await sky.screen_state(front, view, payload.offset);
        await looked();
        return { value: state.text, emits: payload.emit === false ? [] : [{ type: "text", text: state.text }] };
      }
      if (method === "getScreenshot") {
        const { area, lock } = moss ? payload : {};
        if (lock && !session) throw new Error("Locking an area needs a named MOSS session.");
        // Where the screen can't be used at all, that is said before the person is asked.
        await sky.backend.screenInfo();
        // Even a small area can show several apps. Always ask for the screen itself.
        await askForeground("get_screenshot", null);
        const own = await hostWindow("get_screenshot");
        sky.refuseStopped();
        if (view.revision !== revision) throw new Error("The view changed. Look again.");
        const shot = await sky.screen_picture({ display: payload.display, area, lock, legacy: !moss, leaveOut: own.window ? [own.window] : [] }, view);
        const image = await readShot(shot);
        const { id, caption: says } = shot.publish();
        // Where the system can't leave OpenSky's sign out of a picture: where it stands, and how to see what is under it.
        const caption = shot.sign ? `${says ?? ""}Your own sign covers [${shot.sign}]. To see under it, move the pointer there and look again.\n` : says;
        await looked();
        const emits = caption ? [{ type: "text", text: caption }, { type: "image", ...image }] : [{ type: "image", ...image }];
        return { value: caption ? { ...image, view: id, caption } : image, emits: payload.emit === false ? [] : emits };
      }
      if (!SCREEN_ACTS.has(method)) throw new Error(`Unknown screen method ${method}`);
      // The host's small window may stand there, over a numbered control too: it steps aside, and what lies there then is looked up anew.
      let act = null, hidden = null;
      try { act = await sky.screenAct(method, payload); } catch (error) {
        if (!error?.details?.covered || !isOffLimits(error.details.covered)) throw error;
        hidden = error;
      }
      const points = hidden ? hidden.details.places : [[act.x, act.y], ...(Number.isFinite(act.toX) ? [[act.toX, act.toY]] : [])];
      if (hidden || (Number.isFinite(act.x) && act.landsIn.some(isOffLimits))) {
        if ((await hostWindow(SCREEN_ACTS.get(method), points)).there) act = await sky.screenAct(method, payload);
        else if (hidden) throw hidden;
      }
      for (const app of act.landsIn) refuseOffLimits(app, app.question && view.place(app.question));
      await askForeground(SCREEN_ACTS.get(method), act.app);
      await hooks.useApps?.(act.landsIn.map((app) => app.id), "act");
      if (desktopOperation()) await beforeClaim();
      if (view.revision !== revision) throw new Error("The view changed. Look again.");
      act.owner = await claimScreen(act.shownOn ?? sky.screenDisplay);
      const done = await sky.screen_input(act);
      if (Number.isFinite(act.x)) sky.screenPointer = { view, x: act.toX ?? act.x, y: act.toY ?? act.y };
      hooks.acted?.(callerKey(), FOREGROUND_ID);
      return typed(done);
    } catch (error) {
      if (error?.code === "display_changed") {
        // An older picture can be on a different display from the current lock.
        const info = await sky.backend.screenInfo().catch(() => null);
        view.checkLayout(info?.displays ?? []);
      }
      if (method === "getScreenshot" && (error?.code === "access_refused" || error?.code === "access_pending")) {
        sky.endScreen(session, "access ended");
      }
      throw plainError(error);
    }
  }

  // Foreground mode on one window. It is asked for as the rest of foreground mode is: an act by the app it lands in, a picture by the screen itself, and an
  // app the person refused stays refused for both.
  async function windowCall(method, payload, view) {
    if (typeof sky.backend.screenWindow !== "function") {
      throw new Error(`Attaching a window in the foreground is not available on this system (${sky.target}). Use cua.screen for the whole display.`);
    }
    // One of an earlier use may still be on its way back.
    await sky.windowsBack();
    if (method === "detach") {
      await sky.windowDetach(payload.attached, view);
      return { value: null };
    }
    const askBoth = async (action, app) => {
      await askForeground(action, app);
      await askForeground(action, null);
      sky.refuseStopped();
    };
    const ends = view.ends;
    if (method === "attach") {
      if (typeof payload.app !== "string" || !payload.app.trim()) throw new Error("attach takes the app's name first: cua.screen.attach(\"App\", { window: \"title\" }).");
      const app = await sky.identifyApp(payload.app);
      if (!app) throw new Error(`Invalid app: ${payload.app}`);
      refuseOffLimits(app);
      // Where the screen can't be used at all, that is said before the person is asked.
      await sky.backend.screenInfo();
      await askBoth("attach_window", app);
      await hooks.useApps?.([app.id], "picture");
      if (desktopOperation()) await beforeClaim();
      view.checkUse(ends);
      await claimScreen(sky.screenDisplay);
      const { text, ...value } = await sky.windowAttach(app, payload.window, view);
      return { value, emits: [{ type: "text", text }] };
    }
    const win = sky.attachedWindow(payload.attached, view);
    const live = sky.windowUse(win, view, ends);
    const resume = async () => {
      if (win.resting) await sky.windowResume(win, live);
    };
    if (method === "getScreenshot") {
      if (payload.area !== undefined || payload.lock !== undefined || payload.display !== undefined) throw new Error("A picture of an attached window is always the whole window. For an area of the display, use cua.screen.getScreenshot({ area }).");
      await askBoth("get_screenshot", win.app);
      if (desktopOperation()) await beforeClaim();
      view.checkUse(ends);
      await claimScreen(sky.screenDisplay);
      await resume();
      const shot = await win.picture(live);
      const image = await readShot(shot);
      const { id, caption } = shot.publish();
      view.checkUse(ends);
      const emits = [{ type: "text", text: caption }, { type: "image", ...image }];
      return { value: { ...image, view: id, caption }, emits: payload.emit === false ? [] : emits };
    }
    if (!SCREEN_ACTS.has(method)) throw new Error(`Unknown method ${method} of an attached window`);
    const { attached, ...options } = payload;
    // Its arguments and its picture first, with nothing asked and nothing moved. In a new use the window may still have to come back for that.
    let act = win.resting ? null : await sky.windowAct(win, live, method, options);
    // Coming back is what attaching is, and asks for as much.
    if (win.resting) await askBoth(SCREEN_ACTS.get(method), win.app); else await askForeground(SCREEN_ACTS.get(method), win.app);
    sky.refuseStopped();
    await hooks.useApps?.([win.app.id], "act");
    if (desktopOperation()) await beforeClaim();
    view.checkUse(ends);
    const owner = await claimScreen(act?.shownOn ?? sky.screenDisplay);
    await resume();
    act = await sky.windowAct(win, live, method, options, SCREEN_AIMED.has(method));
    let cover = await win.cover(act.places);
    // The host's own small window steps aside where it can, as for any other act.
    if (cover?.app && isOffLimits(cover.app) && (await hostWindow(SCREEN_ACTS.get(method), act.places)).there) {
      act = await sky.windowAct(win, live, method, options);
      cover = await win.cover(act.places);
    }
    if (cover) win.refuseCovered(cover);
    view.checkUse(ends);
    act.owner = owner;
    const done = await sky.screen_input(act);
    win.pointer = act.places.length ? { frame: win.frame, x: act.places.at(-1)[0] - act.inWindow.x, y: act.places.at(-1)[1] - act.inWindow.y } : win.pointer;
    hooks.acted?.(callerKey(), FOREGROUND_ID);
    return typed(done);
  }

  async function computerCall(args) {
    const method = args.method;
    const payload = args.payload ?? {};
    if (method === "target") return { value: sky.target };
    if (method === "list_apps") return { value: await listApps() };
    if (method === "get_app_state") {
      if (payload == null || typeof payload !== "object" || typeof payload.app !== "string") {
        throw new Error("get_app_state needs app as a plain string property");
      }
      const state = await appState(payload.app, { disableDiffing: payload.disableDiff, offset: payload.offset });
      let image = null;
      if (state.screenshot?.url) image = await readShot(state.screenshot);
      else if (state.screenshot?.error) throw new Error(state.screenshot.error);
      return {
        value: {
          app: state.app,
          screenshot: {
            url: image?.url ?? state.screenshot?.url ?? null,
            ...(image?.note ? { note: image.note } : {}),
          },
          text: state.text,
        },
      };
    }
    const skyMethod = method;
    return typed(await callSky(skyMethod, payload, payload.app));
  }

  async function tabCall(args) {
    const tab = requireTab(args.tabId);
    const method = args.method;
    const payload = args.payload ?? {};
    const page = tab.page;
    const known = ["paste", "pressKey", "typeText", "goto", "back", "forward", "reload", "close", "markDeliverable", "markHandoff",
      "click", "type", "press", "scroll", "screenshot", "snapshot", "content", "wait", "url", "title", "select"];
    if (!known.includes(method)) throw new Error(`Unknown tab method ${method}`);
    if (method !== "close" && method !== "markDeliverable" && method !== "markHandoff") await askBrowser(tab.browserId, method);
    if (method === "markDeliverable") { tab.deliverable = true; return { value: null }; }
    if (method === "markHandoff") { tab.handoff = true; return { value: null }; }
    if (method === "close") {
      await page?.close?.();
      tabs.delete(tab.id);
      const browser = browsers.get(tab.browserId);
      if (browser) browser.tabIds = browser.tabIds.filter((item) => item !== tab.id);
      return { value: null };
    }
    if (!page) throw new Error("This tab has no page behind it; open a tab with browser.tabs.new(url) first.");
    checkTabCall(method, payload);
    // These two name their field first, by its number, and click it as app.typeText does; without one they go where the focus is.
    if ((method === "paste" || method === "typeText") && payload.elementIndex != null) await page.click({ element_index: payload.elementIndex, typing: true });
    if (method === "goto") {
      if (typeof page.goto !== "function") throw new Error("This tab cannot navigate; goto(url) is not available on it.");
      const landed = await page.goto(payload.url);
      tab.url = typeof landed === "string" ? landed : payload.url;
    } else if (method === "back" || method === "forward" || method === "reload") {
      if (typeof page[method] !== "function") throw new Error(method === "reload" ? "This tab cannot reload; navigate with goto(url) instead." : `This tab cannot go ${method}; navigate with goto(url) instead.`);
      await page[method]();
    } else if (method === "paste" || method === "typeText") {
      if (page.type) await page.type(payload.text ?? "");
    } else if (method === "type") {
      if (typeof page.type !== "function") throw new Error("This tab cannot be typed into.");
      await page.type(payload.text ?? "", payload.selector ? { selector: payload.selector } : {});
    } else if (method === "pressKey" || method === "press") {
      if (page.press) await page.press(payload.key);
    } else if (method === "click") {
      if (typeof page.click !== "function") throw new Error("This tab cannot be clicked; read its snapshot and act on what it lists.");
      await page.click(payload.target ?? {});
    } else if (method === "select") {
      if (typeof page.select !== "function") throw new Error("This tab can't choose in drop-downs; open the page in the builtin or extension browser.");
      await page.select(payload.target ?? {}, payload.value);
    } else if (method === "scroll") {
      if (typeof page.scroll !== "function") throw new Error("This tab cannot be scrolled.");
      await page.scroll(payload);
    } else if (method === "wait") {
      if (typeof page.wait !== "function") throw new Error("This tab cannot wait.");
      await page.wait(typeof payload === "number" ? { ms: payload } : payload);
    } else if (method === "screenshot") {
      if (typeof page.screenshot !== "function") throw new Error("This tab cannot be pictured.");
      const shot = await page.screenshot();
      const bytes = shot?.bytes instanceof Uint8Array ? shot.bytes : new Uint8Array(shot?.bytes ?? []);
      const value = { width: shot?.width, height: shot?.height, mimeType: shot?.mimeType ?? "image/png", bytes };
      return { value, emits: payload.emit === false ? [] : [{ type: "image", bytes, mimeType: value.mimeType }] };
    } else if (method === "snapshot") {
      if (typeof page.snapshot !== "function") throw new Error("This tab has no snapshot; read it with content().");
      return { value: await page.snapshot() };
    } else if (method === "content") {
      if (typeof page.content !== "function") throw new Error("This tab has no page text to read.");
      return { value: await page.content() };
    } else if (method === "url") {
      const value = typeof page.url === "function" ? await page.url() : refreshTab(tab).url;
      tab.url = value;
      return { value };
    } else if (method === "title") {
      const value = typeof page.title === "function" ? await page.title() : refreshTab(tab).title;
      tab.title = value;
      return { value };
    }
    refreshTab(tab);
    return { value: null };
  }
}
