import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SkyError } from "../errors.mjs";
import { desktopOperation } from "../locked-apps.mjs";
import { toMacCombo } from "../keys.mjs";
import { withPointer } from "../pointer.mjs";
import { DriverClient, SocketClient, pillOf, stopActs } from "./driver-client.mjs";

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

const HELPER_NAME = "OpenSky Helper";

// The name of the host's own app that holds macOS's permissions and does the work in place of OpenSky Helper, or null. A host that
// gives one (OPENSKY_HELPER_NAME) also asks the person for the permissions, in a window of its own: OpenSky then never makes macOS ask.
export function hostHelperName(env = process.env) {
  const name = String(env.OPENSKY_HELPER_NAME ?? "").replace(/[\p{C}\s]+/gu, " ").trim();
  return name && name.length <= 60 ? name : null;
}

const GRANT_PLACES = {
  accessibility: {
    name: "Accessibility",
    steps: "Turn on OpenSky Helper in System Settings > Privacy & Security > Accessibility (add it with + if it is not listed). It takes effect at once.",
  },
  screenRecording: {
    name: "Screen Recording",
    steps:
      "Turn on OpenSky Helper in System Settings > Privacy & Security > Screen & System Audio Recording (add it with + if it is not listed). " +
      "If macOS then offers to quit and reopen OpenSky Helper, accept: MOSS starts the helper again on its own within a few seconds. " +
      "At the first picture macOS asks once more whether OpenSky Helper may record the screen; choose Allow.",
  },
};

function missingGrants(state) {
  return Object.keys(GRANT_PLACES).filter((name) => state?.[name] !== true);
}

const NOTHING_DONE = "Nothing was done in the app.";

function grantWords(missing, asked, done = NOTHING_DONE) {
  const names = missing.map((name) => GRANT_PLACES[name].name);
  const list = names.length === 2 ? `${names[0]} and ${names[1]}` : names[0];
  const lead = asked
    ? `macOS is asking for ${list} for ${HELPER_NAME}.`
    : `${HELPER_NAME} does not have ${list} yet.`;
  const steps = missing.map((name) => GRANT_PLACES[name].steps).join(" ");
  return `${lead} ${steps} Then run the code again. ${done}`;
}

// The same where the host asks: what is missing, and that the answer is the person's.
function hostGrantWords(name, missing, done = NOTHING_DONE) {
  const names = missing.map((grant) => GRANT_PLACES[grant].name);
  return `${name} does not have ${names.join(" and ")} yet. MOSS asks the person for ${names.length === 2 ? "them" : "it"} in a window of its own; ` +
    `if they closed it, they can open it again in MOSS's Settings, under Devices. Run the code again once they have answered; trying before that changes nothing, so tell them in one line and end the turn or do something else. ${done}`;
}

// The host's app doesn't run while the person is being asked, so nothing listening is mostly that.
const hostDownWords = (name) =>
  `${name} is not ready. While MOSS's window asks the person for its permissions, Accessibility and Screen Recording, it does not run: ` +
  "run the code again once they have answered; if they closed the window, they can open it again in MOSS's Settings, under Devices. " +
  "If it has both, MOSS is starting it again: run the code once more in a few seconds. If it says this again, trying further changes nothing: tell the person in one line and end the turn or do something else. Nothing was done in the app.";

const HELPER_DOWN_WORDS =
  "OpenSky Helper is not running right now. MOSS starts it again on its own within a few seconds; run the code again then. If this keeps happening, turn OpenSky off and on in MOSS.";

/** How a request fails, with nothing done, when the helper can't see an app's windows. */
const WITHOUT_ACCESSIBILITY = new Set(["no_window", "window_changed", "no_focused_element", "permission_missing"]);
const PICTURES = new Set(["screenshot", "screen_picture"]);
/** What only cleans up or says who uses the screen: the person's clipboard put back, an act stopped, keys let go, the sign changed or taken down. None of
 *  it needs a permission, and all of it is owed also after one was taken back. */
const CLEAN_UP = new Set(["ping", "clipboard_set", "stop_act", "release_keys", "pill", "pill_card", "pointer", "overlay"]);

// MOSS mode: the helper starts at the first call, so macOS's prompts for its permissions come then too. Until both
// grants are there, a request is answered in words and not sent; the helper is asked to show macOS's prompts once for
// this server, and later requests only look (a ping without a prompt) and say again what is missing. Once both are
// there, requests go straight through. MOSS owns the helper in this mode (`dontLaunch`: this client starts none), so a
// helper that is down is MOSS's to start again, and the words say so. With `hostName` (`hostHelperName`) the host asks for the
// permissions itself: no prompt is raised here at all.
export function guardGrants(client, { dontLaunch = false, hostName = null } = {}) {
  const request = client.request.bind(client);
  let granted = false;
  let asked = false;
  const send = async (cmd, params, timeoutMs) => {
    try {
      return await request(cmd, params, timeoutMs);
    } catch (error) {
      if (dontLaunch && error?.code === "driver_unavailable") throw new SkyError("driver_unavailable", hostName ? hostDownWords(hostName) : HELPER_DOWN_WORDS);
      throw error;
    }
  };
  // A permission the person takes back while the helper runs leaves an app without windows to it, and a picture without its reason: one look then
  // tells the two apart. (Only failures that did nothing are looked at, and a text that broke off: the helper says how far it got.)
  const takenBack = async (error) => {
    const state = await send("ping", { prompt: false }).catch(() => null);
    granted = !state || !missingGrants(state).length;
    const typed = error?.details?.typed;
    if (!granted) refuse(missingGrants(state), typed ? `${typed.count} of ${typed.of} characters were typed before that. Look before typing the rest.` : undefined);
  };
  const checked = async (cmd, params, timeoutMs) => {
    let result;
    try {
      result = await send(cmd, params, timeoutMs);
    } catch (error) {
      if (WITHOUT_ACCESSIBILITY.has(error?.code)) await takenBack(error);
      throw error;
    }
    if (PICTURES.has(cmd) && result?.error) await takenBack();
    return result;
  };
  client.request = async (cmd, params, timeoutMs) => {
    if (CLEAN_UP.has(cmd)) return send(cmd, params, timeoutMs);
    if (granted) return checked(cmd, params, timeoutMs);
    const state = await send("ping", { prompt: false });
    const missing = missingGrants(state);
    if (!missing.length) {
      granted = true;
      return send(cmd, params, timeoutMs);
    }
    if (!hostName && !asked) {
      asked = true;
      await send("ping", { prompt: true }).catch(() => {});
      throw new SkyError("permission_missing", grantWords(missing, true), { missing });
    }
    refuse(missing);
  };
  function refuse(missing, done) {
    if (hostName) throw new SkyError("permission_missing", hostGrantWords(hostName, missing, done), { missing });
    throw new SkyError("permission_missing", grantWords(missing, false, done), { missing });
  }
  return client;
}

/** A helper of before it knew a request has done nothing. */
const unknown = (error) => { if (error?.code !== "unknown_command") throw error; return null; };

export function createMacosBackend(options = {}) {
  const client = options.client ?? createMacosClient(options);
  if (options.grants === true && client instanceof SocketClient) {
    guardGrants(client, { dontLaunch: !client.appPath, hostName: hostHelperName(options.env) });
  }
  // Measurement only: see onReply in driver-client.mjs.
  if (typeof options.onReply === "function") client.onReply = options.onReply;
  // The host may have taken time to answer. Bind ordinary MOSS app work to
  // the unlocked login in which it was requested, including after connecting.
  const unlocked = (cmd, params, timeoutMs) => {
    params = withPointer(cmd, params);
    const op = desktopOperation();
    return client.request(cmd, op ? { ...params, openStamp: op.stamp } : params, timeoutMs);
  };
  // How the last act reached its app: "background", or "brief" when the app came forward for a moment.
  const act = async (cmd, params) => {
    const result = await unlocked(cmd, params);
    if (result?.how) backend.lastHow = result.how;
    return result;
  };
  // A click or a drag as to the active app has a request of its own: a helper that is older than it answers that it doesn't know it, and presses nothing.
  const press = (cmd, asActive, params) => (asActive !== true ? act(cmd, params) : act(`${cmd}_as_active`, params).catch((error) => {
    if (error?.code !== "unknown_command") throw error;
    throw new SkyError("as_active_unavailable", "The OpenSky Helper that is running is older than asActive. Nothing was pressed.");
  }));
  const backend = {
    platform: "macos",
    asActive: true,
    lockState() { return client.request("app_lock"); },
    lockedState(query, app, stamp, file, pictureOnly) {
      return client.request("locked_app_state", { query, appId: app.id, pid: app.pid, stamp, path: file, pictureOnly }, 20000);
    },
    pressLockedMenu(query, { pid, stamp, item }) {
      return client.request("locked_menu", { query, pid, stamp, item });
    },
    lastHow: null,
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
    async identifyApp(query) {
      return (await client.request("identify_app", { query })).app || null;
    },
    async appIcon(query) {
      return (await client.request("app_icon", { query })).png || null;
    },
    async screenInfo() {
      return client.request("screen_info");
    },
    /** The questions of macOS that are open, and one answered: only for the host's own word (../system-question.mjs). */
    async systemQuestions() {
      return (await client.request("system_questions")).questions ?? [];
    },
    async answerQuestion({ id, ...question }) {
      return (await client.request("answer_question", { ...question, window: id }, 20000)).end;
    },
    async screenAppAt({ x, y, inWindow }) {
      const said = await client.request("screen_app_at", { x, y, inWindow });
      return inWindow ? (said.app || said.part ? { ...said.app, part: said.part === true } : null) : said.app || null;
    },
    /** Where an app's window is and what lies over it; `front`: it is brought there first. Without an `id`, the app's windows (../screen-window.mjs). */
    async screenWindow({ app, id, front }) {
      return (front ? unlocked : client.request.bind(client))("screen_window", { query: app.id, pid: app.pid, window: id, front });
    },
    // (Back to its place it goes at the end of the use, also where the Mac was locked meanwhile.)
    async screenWindowPlace({ app, id, back, ...to }) {
      return (back ? client.request.bind(client) : unlocked)("screen_window_place", { ...to, pid: app.pid, window: id, back });
    },
    async screenPicture({ display, path: file, leaveOut = [], windows, window }) {
      return unlocked("screen_picture", { display, path: file, windows, window, ...(leaveOut.length ? { leaveOut } : {}) }, 20000);
    },
    async screenInput({ app, key, modifiers, ...act }) {
      const chord = key ?? modifiers;
      return unlocked("screen_input", { ...act, expect: app?.id, combo: chord ? toMacCombo(chord) : undefined }, 60000);
    },
    ...pillOf(client),
    async setOverlay(active) {
      return client.request("overlay", { active: Boolean(active) });
    },
    async ensureApp(query, options = {}) {
      const result = await unlocked("ensure_app", { query, launch: options.launch !== false });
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
      const result = await unlocked("tree", {
        query: app.id,
        stage: options.stage === true,
        warm: options.warm === true,
        tail: options.tail ?? "",
      });
      for (const node of result.snapshot?.nodes ?? []) if (node.states?.includes("selected")) node.showsSelected = true;
      return result.snapshot;
    },
    async restoreMinimized(app, options = {}) {
      return unlocked("unminimize", {
        query: app.id,
        settle: options.settle !== false,
        early: options.early === true,
        tail: options.tail ?? "",
      });
    },
    async settleRestored(app) {
      return unlocked("settle_window", { query: app.id });
    },
    async screenshot({ app, path: file, restore = true }) {
      return unlocked("screenshot", {
        query: app.id,
        path: file,
        restore,
      }, 20000);
    },
    async click({ app, windowRef, x, y, button, count, key, duration, elementIndex, accessibilityOnly, look, quiet, asActive }) {
      return press("click", asActive, {
        query: app.id, windowRef,
        x,
        y,
        button,
        count,
        elementIndex,
        accessibilityOnly: accessibilityOnly === true,
        combo: key ? toMacCombo(key) : undefined,
        duration,
        look: look === true,
        quiet,
      });
    },
    async drag({ app, windowRef, fromX, fromY, toX, toY, look, quiet, asActive }) {
      return press("drag", asActive, { query: app.id, windowRef, fromX, fromY, toX, toY, look: look === true, quiet });
    },
    async scroll({ app, windowRef, x, y, direction, clicks, pages, elementIndex }) {
      return act("scroll", { query: app.id, windowRef, x, y, direction, clicks, pages, elementIndex });
    },
    async typeText({ app, text }) {
      return act("type_text", { query: app.id, text });
    },
    async pressKey({ app, key, duration, paste }) {
      return act("press_key", { query: app.id, combo: toMacCombo(key), duration, paste });
    },
    /** The text of a plain paste straight into the field with the focus, the clipboard left alone; null where that can't be, with nothing done. */
    async pasteText({ app, text }) {
      const done = await act("paste_text", { query: app.id, text }).catch(unknown);
      return done?.put === true ? done : null;
    },
    /** The same in the app in front, in foreground mode. */
    async screenPasteText(act) {
      const done = await backend.screenInput({ ...act, kind: "pasteText" }).catch(unknown);
      return done?.taken === true ? done : null;
    },
    async setValue({ app, elementIndex, value }) {
      return act("set_value", { query: app.id, elementIndex, value });
    },
    async selectText(args) {
      return act("select_text", {
        query: args.app.id,
        elementIndex: args.elementIndex,
        text: args.text,
        prefix: args.prefix,
        suffix: args.suffix,
        selectionType: args.selectionType,
      });
    },
    async secondary({ app, elementIndex, action }) {
      return act("secondary", { query: app.id, elementIndex, action });
    },
    async clipboardGet() {
      return unlocked("clipboard_get");
    },
    async clipboardSet(data, { initial = false } = {}) {
      return initial ? unlocked("clipboard_set", data) : client.request("clipboard_set", data);
    },
    async isLoading(appId) {
      const result = await unlocked("is_loading", { query: appId });
      return Boolean(result.loading);
    },
    async stopActs() {
      await stopActs(client);
    },
    async releaseKeys() {
      return client.request("release_keys");
    },
    /** Seconds since the last touch of the mouse or the keyboard. */
    async personIdle() {
      return (await client.request("person_idle")).seconds ?? null;
    },
    async typingPause(pid) {
      return (await unlocked("typing_pause", { pid })).ms;
    },
    async cursor() {
      return client.request("cursor");
    },
  };
  return backend;
}
