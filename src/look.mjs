// What a session just looked at or did, told to a host that asks for it (`look: true` where it declares opensky/access, access.mjs): the app,
// its window's title, the display (the whole screen's alone), where the session's own pointer is in the picture, and the picture that was
// taken anyway. A host can then show the person what a session sees while its script still runs.
//
// - Nothing is asked of the system for it: no picture, no list of displays. What isn't known already is left out.
// - The script has its answer first. The word goes after it, and nobody waits for it.
// - At most one a second in each session, the newest of each part; what came in between isn't told.
// - Never what was typed, or which act it was.
import { waylandHere } from "./pointer-art.mjs";
import { windowTitle } from "./tree.mjs";

export const KIND_LOOK = "look";
export const LOOK_NOTICE = "notifications/opensky/look";
export const LOOK_MS = 1_000;

const part = (value, whole) => (Number.isFinite(value) && whole > 0 && value >= 0 && value <= whole ? Math.round((value / whole) * 10_000) / 10_000 : null);
const within = (x, y) => (x === null || y === null ? undefined : { x, y });

/** The place of a point of an app's window in that window's picture. */
export function inWindow(at, window) {
  return at && window ? within(part(at[0], window.width), part(at[1], window.height)) : undefined;
}

/** The place of a point of the desktop in a picture of a display, or of an area of it. */
export function inFrame(point, frame) {
  if (!point || !frame) return undefined;
  const { display, crop } = frame;
  const area = crop ?? { x: 0, y: 0, width: display.width, height: display.height };
  return within(part(point.x - display.x - area.x, area.width), part(point.y - display.y - area.y, area.height));
}

/** `send(note)` hands one word over. `later` and `wait` are the clock, for tests. */
export function createLooks({ send, now = Date.now, everyMs = LOOK_MS, later = setImmediate, wait = setTimeout, stop = clearTimeout }) {
  const sessions = new Map();

  function tell(session) {
    const held = sessions.get(session);
    if (!held?.next) return;
    const { image, ...note } = held.next;
    held.next = null;
    held.at = now();
    // The bytes become text only here, once nobody waits for them.
    send({ session, ...note, ...(image ? { image: Buffer.from(image).toString("base64") } : {}) });
  }

  return {
    /** Remembers what happened and returns at once. */
    note(session, look) {
      if (!session) return;
      let held = sessions.get(session);
      if (!held) sessions.set(session, (held = { at: -Infinity, next: null, timer: null }));
      const due = held.next !== null;
      // An act after a look moved the pointer in the very picture that still waits.
      held.next = look.image || held.next?.app !== look.app ? look : { ...held.next, ...look };
      if (due) return;
      const rest = held.at + everyMs - now();
      if (rest <= 0) { later(() => tell(session)); return; }
      held.timer = wait(() => tell(session), rest);
      held.timer.unref?.();
    },
    /** The session is done with its apps and the screen: nothing more is told of it. */
    end(session) {
      stop(sessions.get(session)?.timer);
      sessions.delete(session);
    },
    close() { for (const session of [...sessions.keys()]) this.end(session); },
  };
}

const LOOKS = new Set(["getScreenshot", "getAXStateAndScreenshot"]);
const SILENT = new Set(["approve"]);

/** What a call that went well is told as; null where there is nothing to say. `result` is what the script gets. */
export function lookOf(sky, name, args, result) {
  const payload = args?.payload ?? {};
  const method = args?.method;
  const picture = LOOKS.has(method) ? (method === "getScreenshot" ? result?.value : result?.value?.screenshot) : null;
  const image = picture?.bytes?.length ? { image: picture.bytes } : {};
  if (name === "app" && !SILENT.has(method)) {
    const id = sky.lastResolvedAppId;
    const known = sky.readApps.get(id) ?? (sky.resolvedApp?.id === id ? sky.resolvedApp : null);
    const app = known?.displayName || known?.appName;
    if (!app) return null;
    const tree = sky.trees.get(id);
    const title = tree ? windowTitle(tree) : "";
    const last = waylandHere() ? null : sky.pointerAt;
    const pointer = last?.app === id ? inWindow(last.at, last.window) : undefined;
    return { app, ...(title ? { title } : {}), ...(pointer ? { pointer } : {}), ...image };
  }
  if (name === "screen" && !waylandHere()) {
    const view = sky.screenView();
    if (method === "attach" || method === "detach") return null;
    if (payload.attached != null) {
      const win = view.windows.get(payload.attached);
      if (!win) return null;
      const seen = win.frame, at = win.pointer;
      const pointer = seen && at ? inFrame(at, { display: { x: 0, y: 0 }, crop: { x: seen.left, y: seen.top, width: seen.wide, height: seen.high } }) : undefined;
      return { app: win.app.displayName, ...(win.title ? { title: win.title } : {}), ...(pointer ? { pointer } : {}), ...image };
    }
    const frame = view.frame;
    if (!frame) return null;
    const pointer = sky.screenPointer?.view === view ? inFrame(sky.screenPointer, frame) : undefined;
    return { display: frame.index, ...(pointer ? { pointer } : {}), ...image };
  }
  return null;
}
