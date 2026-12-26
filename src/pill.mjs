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

export function createPill(backend, { now = Date.now } = {}) {
  // Who used the screen last comes last. A driver that draws no pill has no `pill`.
  const users = new Map();
  let card = null;
  // Nothing an agent does waits for the pill or fails because of it.
  const draw = (state) => { Promise.resolve(backend.pill?.(state)).catch(() => {}); };
  const last = () => [...users].findLast(([, one]) => one.until > now());
  const show = ([, one]) => draw({ ...one.who, seconds: one.until === Infinity ? HELD_SECONDS : (one.until - now()) / 1000, ...(one.display == null ? {} : { display: one.display }), ...(card ? { card } : {}) });
  return {
    used(session, meta, display) {
      const one = { who: whoOf(meta), until: Infinity, display };
      users.delete(session);
      users.set(session, one);
      show([session, one]);
    },
    /** Its call is over: another session may take the screen now. The name stays a while, for the next call of the same turn. */
    letGo(session) {
      const one = users.get(session);
      if (!one || one.until !== Infinity) return;
      one.until = now() + PILL_SECONDS * 1000;
      if (last()?.[0] === session) show([session, one]);
    },
    ended(session) {
      const shown = last();
      if (!users.delete(session) || shown?.[0] !== session) return;
      const next = last();
      if (next) show(next);
      else draw(null);
    },
    card(place) {
      card = place;
      if (last()) Promise.resolve(backend.pillCard?.(place)).catch(() => {});
    },
    /** Whether anyone uses the screen, or did a moment ago. */
    shown() { return last() !== undefined; },
    /** Whose work the person stopped; nobody's, when it was over already. */
    pressed() {
      const shown = last();
      if (!shown) return undefined;
      users.delete(shown[0]);
      return { session: shown[0] };
    },
  };
}
