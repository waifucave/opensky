// What the Windows and Linux drivers have in common. An act's reply says how it reached the app: "background"
// (the app's own accessibility interface or a message to it) or "foreground" (in front, with the real keyboard; the
// real pointer only in foreground mode). `lastHow` keeps the last one.
import { SkyError } from "../errors.mjs";
import { calls } from "../call-context.mjs";
import { withPointer } from "../pointer.mjs";
import { pillOf, stopActs } from "./driver-client.mjs";

// Before the first request that needs apps, and again until it says yes, the driver is asked whether it can work here at all. When it
// can't, the answer is one plain line (`why` makes it from the driver's ping, or from its failing to start); browser tabs never come this way.
// A driver's start is this computer's work and not the script's: it has a limit of its own, and the call's clock stands still meanwhile. The first
// one on a Windows computer that was just turned on can take most of the time a call has.
export function guardReady(client, why) {
  const request = client.request.bind(client);
  let ready = false;
  client.request = async (cmd, params, timeoutMs) => {
    // (One that ended since then starts anew with this request.)
    if ((ready && client.connected !== false) || cmd === "ping") return request(cmd, params, timeoutMs);
    let state;
    let failed;
    const goOn = calls.getStore()?.clock?.hold();
    try { state = await request("ping", {}, 60000); } catch (error) { failed = error; } finally { goOn?.(); }
    const line = why(state, failed);
    if (line) throw new SkyError("apps_unavailable", `${line} Nothing was done. Browser tabs work.`);
    ready = true;
    return request(cmd, params, timeoutMs);
  };
  return client;
}

export function createDesktopBackend({ platform, client, combo }) {
  const act = async (cmd, params, timeoutMs) => {
    if (params.keys === "ask") params.editOwner = calls.getStore()?.editOwner;
    const result = await client.request(cmd, withPointer(cmd, params), timeoutMs);
    if (result?.how) backend.lastHow = result.how;
    return result;
  };
  const chord = (key) => (key ? combo(key) : undefined);
  const backend = {
    platform,
    words: platform,
    lastHow: null,
    async close() { await client.close(); },
    // The first request also starts the driver, which on Windows compiles it.
    async doctor() { return client.request("ping", {}, 60000); },
    async listApps() { return (await client.request("list_apps", {}, 60000)).apps; },
    async identifyApp(query) { return (await client.request("identify_app", { query }, 60000)).app || null; },
    async appIcon(query) { return (await client.request("app_icon", { query })).png || null; },
    async lookupRunning(query) { return (await client.request("lookup_running", { query }, 60000)).app || null; },
    async appTerminated(app) { return (await client.request("app_terminated", { query: app?.id ?? "" })).terminated === true; },
    async ensureApp(query, options = {}) { return (await client.request("ensure_app", withPointer("ensure_app", { query, launch: options.launch !== false }), 60000)).app; },
    async tree(app) {
      const { snapshot } = await client.request("tree", withPointer("tree", { query: app.id }), 30000);
      // The list says which entry, tab or box is selected or ticked.
      for (const node of snapshot.nodes) if (node.states?.some((state) => state === "selected" || state === "checked")) node.showsSelected = true;
      return snapshot;
    },
    async screenshot({ app, path: file }) {
      try {
        return await client.request("screenshot", withPointer("screenshot", { query: app.id, path: file }), 20000);
      } catch (error) {
        if (error instanceof SkyError) return { error: error.message };
        throw error;
      }
    },
    async click({ app, windowRef, x, y, button, count, key, duration, elementIndex, look }) {
      return act("click", { query: app.id, windowRef, x, y, button, count, elementIndex, combo: chord(key), duration, look: look === true });
    },
    async drag({ app, windowRef, fromX, fromY, toX, toY }) { return act("drag", { query: app.id, windowRef, fromX, fromY, toX, toY }); },
    async scroll({ app, windowRef, x, y, direction, clicks, pages, elementIndex }) {
      return act("scroll", { query: app.id, windowRef, x, y, direction, clicks, pages, elementIndex });
    },
    // `keys`: whose the person's keyboard is while the app has to come forward for it (../sky.mjs).
    async typeText({ app, text, keys }) { return act("type_text", { query: app.id, text, keys }, 60000); },
    async pressKey({ app, key, duration, keys, paste }) { return act("press_key", { query: app.id, combo: chord(key), duration, keys, paste }); },
    async setValue({ app, elementIndex, value, keys }) { return act("set_value", { query: app.id, elementIndex, value, keys }); },
    async selectText({ app, elementIndex, text, prefix, suffix, selectionType }) {
      return act("select_text", { query: app.id, elementIndex, text, prefix, suffix, selectionType });
    },
    async secondary({ app, elementIndex, action }) { return act("secondary", { query: app.id, elementIndex, action }); },
    async clipboardGet() { return client.request("clipboard_get"); },
    async clipboardSet(data) { return client.request("clipboard_set", data); },
    async isLoading(appId) { return Boolean((await client.request("is_loading", { query: appId })).loading); },
    async stopActs() { await stopActs(client); },
    async releaseKeys() { return client.request("release_keys"); },
    // Seconds since the person last touched the mouse or the keyboard, or null where the system does not say.
    async personIdle() { return (await client.request("person_idle")).seconds ?? null; },
    async cursor() { return client.request("cursor"); },
    ...pillOf(client),
    async screenInfo() { return client.request("screen_info", {}, 60000); },
    async screenAppAt({ x, y, inWindow }) {
      const said = await client.request("screen_app_at", { x, y, inWindow });
      return inWindow ? (said.app || said.part ? { ...said.app, part: said.part === true } : null) : said.app || null;
    },
    /** Where an app's window is and what lies over it; `front`: it is brought there first. Without an `id`, the app's windows (../screen-window.mjs). */
    async screenWindow({ app, id, front }) { return client.request("screen_window", { query: app.id, pid: app.pid, window: id, front }); },
    async screenWindowPlace({ app, id, ...to }) { return client.request("screen_window_place", { ...to, pid: app.pid, window: id }); },
    async screenPicture({ display, path: file, windows, window }) { return client.request("screen_picture", { display, path: file, windows, window }, windows ? 20000 : undefined); },
    async screenInput({ app, key, modifiers, ...input }) {
      return act("screen_input", { ...input, expect: app?.id, combo: chord(key ?? modifiers) }, 60000);
    },
  };
  return backend;
}
