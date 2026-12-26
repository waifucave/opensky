import { SkyError } from "./errors.mjs";

// The pill at the top of the screen that says who is using this computer, with its Stop. The driver draws it (backend.pill); here is who it names, for
// how long, and what the person's press on Stop means.

/** Where the host says with a call who makes it: `{ name, color, darkColor? }`, the colours as `#rrggbb`. */
export const WHO_META = "opensky/who";
/** From the host: its card at the top of the screen, `{ card: { x, y, width, height } }` in the screen's own points, or `{ card: null }` once it closed. */
export const CARD_NOTICE = "notifications/opensky/screen-card";
/** To the host: the person pressed Stop on the pill: `{ version, kind: "stopped", session }`, where its other words are (../access.mjs). */
export const STOPPED_NOTICE = "notifications/opensky/screen-stopped";
/** From the host: a session is done with the screen. */
export const ENDED_NOTICE = "notifications/opensky/screen-ended";
/** How long it stays after the call that used the screen is over. */
export const PILL_SECONDS = 30;
/** After typing or a key in an attached app that needed the person's keyboard: long enough to read it, and to press Stop. */
export const KEYS_SECONDS = 3;
/** While a call holds the screen the driver isn't told an end. */
export const HELD_SECONDS = 24 * 3600;
export const PRESSED_STOP = "The person pressed Stop on the screen. What ran ended where it stood: some of it may be done, the rest is not. Do nothing more on this computer, and wait for what they say next.";

const NAME_MAX = 80;
const hex = (value) => (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : undefined);

export function whoOf(meta) {
  const said = meta?.[WHO_META];
  const name = typeof said?.name === "string" ? said.name.replace(/\s+/g, " ").trim().slice(0, NAME_MAX) : "";
  return { name: name || "OpenSky", ...(hex(said?.color) ? { color: said.color } : {}), ...(hex(said?.darkColor) ? { darkColor: said.darkColor } : {}) };
}

export function cardOf(value) {
  const place = value?.card;
  return place && ["x", "y", "width", "height"].every((key) => Number.isFinite(place[key])) ? { x: place.x, y: place.y, width: place.width, height: place.height } : null;
}

/** The driver that would do the act hasn't confirmed whose the screen is: it went, or something else came in between. */
export const signLost = (why = "The screen was no longer this session's when this was to begin.") => new SkyError("sign_lost", `${why} Nothing was done. Look at the screen again.`);

/** One owner at a time, or none, and every change of it has a higher number than all before, also than an earlier server's: a driver keeps the newest it
 *  heard and ignores what is older. An owner is a session from its first claim until it ends, is stopped, or another session claims; it has a number of its
 *  own (`owner`), which its acts carry and which the driver says back with a press on Stop. A driver refuses the acts and the drawing of an owner that was
 *  stopped by itself, without a word from here. */
export function createPill(backend, { now = Date.now } = {}) {
  let newest = 0;
  let current = null;
  let card = null;
  /** Whose each owner's number is, for as long as a press on their sign can still mean them. */
  const owners = new Map();
  const next = () => { newest = Math.max(newest + 1, now()); return newest; };

  // What there is now, told to the driver and confirmed. That there is nobody has to be known, so it is said again when no answer came; a driver that has
  // gone took its sign along, and none is started to hear that.
  async function say() {
    const number = newest;
    const state = current ? { owner: current.owner, ...current.who, seconds: current.until === Infinity ? HELD_SECONDS : Math.max(0, current.until - now()) / 1000,
      ...(current.openStamp == null ? {} : { openStamp: current.openStamp }),
      ...(current.display == null ? {} : { display: current.display }), ...(card ? { card } : {}) } : {};
    for (let turn = 0; ; turn += 1) {
      try {
        return backend.pill ? await backend.pill({ number, ...state }) : { applied: true };
      } catch (error) {
        // (A claim without an answer is none: `confirmed`.)
        if (current || newest !== number || turn === 2) return undefined;
      }
    }
  }
  const change = (one) => {
    current = one;
    next();
    const said = say();
    if (one) one.said = said;
    return said;
  };
  const over = (one) => one.until !== Infinity && one.until <= now();
  // The owner's number, once the driver has said that the sign is theirs. Every act of a call waits for that, also one beside the act that claimed. A
  // later word about the same owner (another display) is the one that counts then.
  async function confirmed(one, call) {
    const said = await one.said;
    if (said?.stopped === true || call.stopped) throw new SkyError("stopped", "This call was stopped. Nothing more was done.");
    if (current?.owner !== one.owner) throw signLost();
    if (current.said !== one.said) return confirmed(current, call);
    if (said?.applied !== true) throw signLost(said ? "The sign that says who uses the screen couldn't be shown." : undefined);
    one.confirmed = true;
    return one.owner;
  }

  return {
    // An attached edit can belong to the name still on screen, even during
    // its next call. This identifies Stop only. It never grants the keyboard.
    editOwner(session) {
      return current && current.session === session && !over(current) ? current.owner : undefined;
    },
    /** The screen is this call's from here on. Resolves once the driver knows it, to the number its acts carry; a call that is over claims nothing. */
    async claim(call, display, openStamp) {
      if (call.stopped) throw new SkyError("stopped", "This call was stopped. Nothing more was done.");
      // A Mac can lock and unlock inside a single script. Neither an earlier
      // confirmation nor its timed extension can cross that change.
      const live = current?.openStamp === openStamp ? current : null;
      if (live?.call === call && live.until === Infinity && (display == null || display === live.display)) return confirmed(live, call);
      const same = live && live.session === call.session && !over(live) ? live : null;
      const owner = same?.owner ?? next();
      owners.set(owner, call.session);
      // (The last ones are enough: a press comes back within moments.)
      if (owners.size > 100) owners.delete(owners.keys().next().value);
      void change({ owner, session: call.session, call, openStamp, who: whoOf(call.meta), until: Infinity, before: same?.until ?? 0, display: display ?? same?.display });
      return confirmed(current, call);
    },
    /** The call has let the screen go: another session may take it now. The name stays a while, for the next call of the same turn. */
    letGo(call, seconds = PILL_SECONDS) {
      if (current?.call !== call || current.until !== Infinity) return;
      // An unsuccessful or unfinished draw gets no timed extension.
      if (!current.confirmed) { void change(null); return; }
      const before = current.before === Infinity ? 0 : current.before;
      void change({ ...current, call: null, until: Math.max(before, now() + seconds * 1000) });
    },
    ended(session) {
      for (const [owner, whose] of owners) if (whose === session) owners.delete(owner);
      if (current?.session === session) void change(null);
    },
    /** The whole driver is gone, or just the child that drew this owner's sign. */
    lost(owner) { if (current && (owner == null || current.owner === owner)) void change(null); },
    card(place) {
      card = place;
      if (current) Promise.resolve(backend.pillCard?.(place)).catch(() => {});
    },
    /** Whose work the person stopped, by the number of the sign they pressed; undefined when that use is over. */
    pressed(owner) {
      if (!owners.has(owner)) return undefined;
      const session = owners.get(owner);
      owners.delete(owner);
      if (current?.owner === owner) void change(null);
      return { session };
    },
  };
}
