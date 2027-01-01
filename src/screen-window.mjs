import { SkyError } from "./errors.mjs";
import { isOffLimits, refuseOffLimits } from "./app-rules.mjs";
import { nextPicture, oldPicture, pictureSize } from "./screen-view.mjs";
import { questionsOpen } from "./system-question.mjs";

// Foreground mode on one window (`cua.screen.attach`). The mouse and keyboard are the person's, as in the rest of foreground mode; only what the pictures
// show and what a point means is the window's. A driver says where the window is, what of its app belongs to it and what lies over it (`screenWindow`), and
// moves it (`screenWindowPlace`). Everything here is in the screen's own points, but for a picture's pixels.

const HISTORY = 50;
/** Room left between the window and what it was moved away from. */
const GAP = 8;
/** A window is made no smaller than this, and never less than half of what it was, each way. */
const LEAST = { width: 320, height: 240 };
const TRIES = 4;

const INSTEAD = "`cua.screen` still shows and works on the whole display.";
const STATES = {
  quit: (win) => `${win.app.displayName} has quit.`,
  closed: (win) => `The window ${named(win)} was closed.`,
  minimized: (win) => `The window ${named(win)} is minimised.`,
  hidden: (win) => `${win.app.displayName} is hidden.`,
  elsewhere: (win) => `The window ${named(win)} is on another space, not on the screen now.`,
};

function named(win) {
  return `${win.title ? `${JSON.stringify(win.title.slice(0, 80))} ` : ""}of ${win.app.displayName}`;
}

function notThere(win, state) {
  const back = win.attaching || state === "quit" || state === "closed" ? "" : ` \`cua.screen.attach(${JSON.stringify(win.app.displayName)})\` brings it back.`;
  return new SkyError("window_gone", `${(STATES[state] ?? STATES.closed)(win)} Nothing was done.${back} ${INSTEAD}`);
}

const right = (box) => box.x + box.width;
const bottom = (box) => box.y + box.height;
export const boxOf = ({ x, y, width, height }) => ({ x, y, width, height });
const inside = (box, outer) => box.x >= outer.x && box.y >= outer.y && right(box) <= right(outer) && bottom(box) <= bottom(outer);
const sameBox = (a, b) => ["x", "y", "width", "height"].every((key) => Math.abs(a[key] - b[key]) <= 2);

export function overlap(a, b) {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const width = Math.min(right(a), right(b)) - x, height = Math.min(bottom(a), bottom(b)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function around(boxes) {
  const x = Math.floor(Math.min(...boxes.map((box) => box.x))), y = Math.floor(Math.min(...boxes.map((box) => box.y)));
  return { x, y, width: Math.ceil(Math.max(...boxes.map(right))) - x, height: Math.ceil(Math.max(...boxes.map(bottom))) - y };
}

/** The nearest place in `work` where the window lies under none of `over`; smaller only with `smaller`, and null where there is none. */
export function freePlace(window, work, over, smaller = false) {
  const free = (box) => inside(box, work) && !over.some((one) => overlap(box, one));
  const far = (box) => Math.hypot(box.x - window.x, box.y - window.y);
  const clamp = (at, from, to) => Math.max(from, Math.min(at, to));
  const at = (axis, size) => {
    const from = work[axis], to = work[axis] + work[size] - window[size];
    return [clamp(window[axis], from, to), from, to, ...over.flatMap((one) => [one[axis] - GAP - window[size], one[axis] + one[size] + GAP])];
  };
  const places = at("x", "width").flatMap((x) => at("y", "height").map((y) => ({ ...boxOf(window), x, y }))).filter(free);
  if (places.length) return places.reduce((best, one) => (far(one) < far(best) ? one : best));
  if (!smaller) return null;
  const starts = (axis, size) => [work[axis], ...over.map((one) => one[axis] + one[size] + GAP)];
  const ends = (axis, size) => [work[axis] + work[size], ...over.map((one) => one[axis] - GAP)];
  let best = null;
  for (const x of starts("x", "width")) for (const y of starts("y", "height")) for (const x2 of ends("x", "width")) for (const y2 of ends("y", "height")) {
    const box = { x, y, width: Math.floor(Math.min(x2 - x, window.width)), height: Math.floor(Math.min(y2 - y, window.height)) };
    if (["width", "height"].some((size) => box[size] < Math.min(window[size], Math.max(LEAST[size], window[size] / 2))) || !free(box)) continue;
    if (!best || box.width * box.height > best.width * best.height) best = box;
  }
  return best;
}

/** Names a part of `box` in the pixels of its picture. */
function pixelsIn(box, size) {
  const across = size.width / box.width, down = size.height / box.height;
  return (part) => {
    const x = Math.max(0, Math.round((part.x - box.x) * across)), y = Math.max(0, Math.round((part.y - box.y) * down));
    return `[${[x, y, Math.min(size.width - x, Math.round(part.width * across)), Math.min(size.height - y, Math.round(part.height * down))]}]`;
  };
}

/** The display most of the window is on. */
export function displayOf(displays, box) {
  const area = (display) => { const part = overlap(display, box); return part ? part.width * part.height : 0; };
  return displays.reduce((best, one) => (area(one) > area(best) ? one : best), displays.find((one) => one.main) ?? displays[0]);
}

/** One window a session works on in the foreground. */
export class AttachedWindow {
  frames = new Map();
  frame = null;
  /** A pair without its picture's number is taken while every picture so far shows the window in one and the same way. */
  numbered = false;
  /** Where it was before it was moved out of the way, and where that put it. */
  home = null;
  placed = null;
  /** The person moved it: it stays where it is. */
  stays = false;
  refused = null;
  signSeen = false;
  attaching = false;
  /** Attached, and not detached since. */
  open = false;
  /** Its last use is over; the next one brings it forward first. */
  resting = false;
  /** One that isn't shown can be brought back. */
  returns = true;
  notice = "";

  constructor(sky, app, id) {
    Object.assign(this, { sky, app, id, title: "" });
  }

  /** Where the window is now; a window that isn't on the screen ends in a plain answer. */
  async now(live) {
    const said = await this.sky.backend.screenWindow({ app: this.app, id: this.id });
    live();
    if (said.now?.title !== undefined) this.title = said.now.title;
    const state = said.now ? "open" : said.app ? said.windows?.find((one) => one.id === this.id)?.state ?? "closed" : "quit";
    this.returns = !["closed", "quit"].includes(state);
    if (!said.now) throw notThere(this, state);
    // One that isn't where it was put was moved since, and not by us: it is left there.
    if (this.placed && !sameBox(said.now, this.placed)) { this.placed = this.home = null; this.stays = true; }
    return said.now;
  }

  /** What lies over the window, as far as it matters to somebody who works in it. OpenSky's own sign gives way by itself. */
  covers(now, box) {
    return (now.above ?? []).filter((one) => !one.sign).map((one) => ({ ...one, part: overlap(one, box) })).filter((one) => one.part);
  }

  /** Moves the window from under what stays on top of all others, or onto its display. Resolves to where it is then. */
  async makeRoom(now, live, { smaller = false, wait = false } = {}) {
    // An open menu would close, or stay behind.
    if (this.stays || (now.parts ?? []).length) return now;
    const { displays } = await this.sky.backend.screenInfo();
    const display = displayOf(displays, now);
    if (!display) return now;
    const work = display.work ?? display;
    const over = (now.above ?? []).filter((one) => one.stays && !one.sign && overlap(one, display));
    // The sign counts once: it steps aside for every act, and the window would follow it around.
    const signs = this.signSeen ? [] : (now.above ?? []).filter((one) => one.sign && overlap(one, now));
    const covered = over.filter((one) => overlap(one, now));
    const off = !inside(now, display);
    if ((now.above ?? []).some((one) => one.sign)) this.signSeen = true;
    if (!covered.length && !signs.length && !off) return now;
    if (now.fullScreen || !now.movable) return now;
    const signsNow = (now.above ?? []).filter((one) => one.sign);
    const to = freePlace(now, work, [...over, ...signsNow])
      ?? (covered.length || off ? freePlace(now, work, over, smaller && now.resizable) : null);
    // What the app didn't take once isn't tried again.
    const wanted = to && JSON.stringify(to);
    if (!to || wanted === this.refused) return now;
    const from = boxOf(now), home = this.home;
    const place = (box) => this.sky.backend.screenWindowPlace({ app: this.app, id: this.id, ...box });
    let put;
    try {
      put = await (wait ? this.sky.unlessPerson(() => place(to)) : place(to));
    } catch (error) {
      // A picture doesn't wait for the person, and says what lies over the window.
      if (!wait && error?.code === "person_active") return now;
      throw error;
    }
    try { live(); } catch (error) {
      await place({ ...(home ?? from), back: true });
      throw error;
    }
    // An app that keeps its size or its place may end up no better than before.
    if (sameBox(put, from) || over.some((one) => overlap(one, put))) {
      if (!sameBox(put, from)) await place({ ...from, back: true });
      this.refused = wanted;
      return this.now(live);
    }
    this.home ??= from;
    this.placed = boxOf(put);
    const why = covered.length ? ` out from under ${[...new Set(covered.map((one) => (one.prompt ? "a question of the system" : one.app?.alert ?? one.app?.displayName ?? "another window")))].join(" and ")}` : off ? " onto the display" : "";
    this.notice = `The window was moved${why}${put.width < from.width - 2 || put.height < from.height - 2 ? ` and made smaller, ${Math.round(put.width)}x${Math.round(put.height)}` : ""}; it goes back when you detach. `;
    return this.now(live);
  }

  /** What a question of the system asks and where it lies, for somebody who works in this window; `at` names a part of its picture. */
  questions(now, box, at) {
    const above = (now.above ?? []).filter((one) => one.prompt);
    // A driver that can't read them names only the ones over the window.
    return questionsOpen(now.questions ?? above, (one) => {
      const part = overlap(one, box);
      if (!part) return "is open beside this window";
      return above.some((other) => other.id === one.id) ? `lies over this window at ${at(part)}` : "is open behind this window";
    }, this.sky.asksQuestions?.() === true);
  }

  /** What its picture would say of them now. */
  async questionsNow(now) {
    const { displays } = await this.sky.backend.screenInfo();
    const box = boxOf(now), display = displayOf(displays, now);
    return display ? this.questions(now, box, pixelsIn(box, pictureSize(display, box))) : "";
  }

  async picture(live) {
    let now = await this.makeRoom(await this.now(live), live, { smaller: true });
    for (let turn = 0; turn < TRIES; turn += 1) {
      const parts = now.parts ?? [];
      const { displays } = await this.sky.backend.screenInfo();
      const display = displayOf(displays, now);
      if (!display) throw new SkyError("no_display", "There is no display to work on.");
      this.sky.screenDisplay = display.id;
      // The window alone is taken by itself, also where it moves or reaches over an edge. With more of its app, it is that part of the display.
      const box = parts.length ? overlap(around([now, ...parts]), display) : boxOf(now);
      if (!box) throw new SkyError("screenshot_failed", `The window is not on a display. ${INSTEAD}`);
      const size = pictureSize(display, box);
      const image = await this.sky.takeScreen({
        display: { ...display, area: { ...box, x: box.x - display.x, y: box.y - display.y }, output: size },
        windows: [this.id, ...parts.map((one) => one.id)], window: boxOf(now),
      });
      live();
      if (image.changed) { now = await this.now(live); continue; }
      if (image.error) return image;
      return { ...image, publish: () => { live(); return this.#publish(now, box, size, image, parts); } };
    }
    throw new SkyError("window_changed", "The window kept changing while its picture was taken. Look again.");
  }

  #publish(now, box, size, image, parts) {
    if (image.width !== size.width || image.height !== size.height) throw new SkyError("screenshot_failed", "The window did not return the requested picture. Look again.");
    const frame = { id: nextPicture(), left: box.x - now.x, top: box.y - now.y, wide: box.width, high: box.height, ...size, window: { width: now.width, height: now.height } };
    const before = this.frame;
    if (before && ["left", "top", "wide", "high", "width", "height"].some((key) => before[key] !== frame[key])) this.numbered = true;
    this.frame = frame;
    this.frames.set(frame.id, frame);
    if (this.frames.size > HISTORY) this.frames.delete(this.frames.keys().next().value);
    const notice = this.notice;
    this.notice = "";
    const pixels = pixelsIn(box, size);
    const covers = this.covers(now, box);
    const over = covers.filter((one) => !one.prompt).slice(0, 6).map((one) => `${one.app?.alert ?? one.app?.displayName ?? "another window"} at ${pixels(one.part)}`);
    const caption = `${notice}Window ${named(this)}, picture ${size.width}x${size.height}. Points [x,y,${frame.id}].`
      + (parts.some((one) => !inside(one, now)) ? " It also shows what the app opened outside the window." : "")
      + (over.length ? ` Over it, not shown here: ${over.join(", ")}.` : "")
      + this.questions(now, box, pixels)
      + (image.old ? ` ${oldPicture(image.old)}` : "")
      + (now.front ? "" : " Another window is in front: attach again before typing.") + "\n";
    return { id: frame.id, caption };
  }

  /** The place in the window a point of one of its pictures means. */
  point(target) {
    if (!Array.isArray(target) || !Number.isFinite(target[0]) || !Number.isFinite(target[1])) {
      throw new SkyError("invalid_argument", "A target in an attached window is a point [x, y] of its picture");
    }
    const bare = target.length === 2;
    if (bare && this.numbered) {
      const all = [...this.frames.values()].reverse().map((one) => `${one.id} (${one.width}x${one.height})`);
      throw new SkyError("missing_argument", `Its pictures differ in what they show. Use [x,y,view] with the picture's number. Newest first: ${all.join(", ")}.`);
    }
    const frame = bare ? this.frame : this.frames.get(target[2]);
    if (!frame) throw bare && target.length === 2
      ? new SkyError("missing_argument", "Look at the window first, with its getScreenshot()")
      : new SkyError("screen_changed", "That number is of no picture of this window. Use [x,y,view] from one, or take a new one.");
    const [x, y] = target;
    if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) throw new SkyError("out_of_bounds", `Coordinate ${x},${y} is outside ${frame.width}x${frame.height}`);
    return { frame, x: frame.left + x * frame.wide / frame.width, y: frame.top + y * frame.high / frame.height };
  }

  /** The act's places on the screen, for the window where it is now. A size the picture doesn't have is another picture. */
  aim(act, now) {
    for (const one of act.points) {
      if (Math.abs(one.frame.window.width - now.width) > 0.5 || Math.abs(one.frame.window.height - now.height) > 0.5) {
        throw new SkyError("window_changed", "The window changed its size since that picture. Nothing was done; look again.");
      }
    }
    const [from, to] = act.points;
    if (from) Object.assign(act, { x: now.x + from.x, y: now.y + from.y });
    if (to) Object.assign(act, { toX: now.x + to.x, toY: now.y + to.y });
    act.inWindow = { id: this.id, pid: this.app.pid, ...boxOf(now) };
    this.at = boxOf(now);
    return act.points.map((one) => [now.x + one.x, now.y + one.y]);
  }

  /** What covers one of these places, or null. A menu or dialog of the window's own app is no cover. */
  async cover(places) {
    for (const [x, y] of places) {
      const there = await this.sky.backend.screenAppAt({ x, y, inWindow: { id: this.id, pid: this.app.pid } });
      if (!there?.part) return { app: there ?? null };
    }
    return null;
  }

  /** Where a part of the screen is in the window's newest picture, by the last place the window was seen at. */
  #inPicture(box) {
    const { frame, at } = this;
    if (!frame || !at) return null;
    const area = { x: at.x + frame.left, y: at.y + frame.top, width: frame.wide, height: frame.high }, part = overlap(box, area);
    return part && pixelsIn(area, frame)(part);
  }

  refuseCovered({ app }) {
    if (app?.question) refuseOffLimits(app, this.#inPicture(app.question));
    if (app && isOffLimits(app)) throw new SkyError("off_limits", `${JSON.stringify(app.displayName || app.id)} covers that place, and it is off limits: only the person works there. Nothing was done.`);
    const what = !app ? "Nothing of the window is at that place now"
      : app.id === this.app.id ? `Another window of ${app.displayName} covers that place` : app.alert ? `There is ${app.alert} over that place; cua.screen can click its buttons` : `${app.displayName || app.id} covers that place`;
    throw new SkyError("front_changed", `${what}. Nothing was done. Look again; attaching again brings the window to the front.`);
  }

  /** Back to where it was, unless somebody moved it since. */
  async putBack() {
    const { home, placed } = this;
    this.home = this.placed = null;
    if (!home) return;
    const said = await this.sky.backend.screenWindow({ app: this.app, id: this.id });
    if (said.now && sameBox(said.now, placed)) await this.sky.backend.screenWindowPlace({ app: this.app, id: this.id, ...home, back: true });
  }

  /** The use is over, as at a turn's end. The window goes back; it and its pictures count on, and the next call brings it into use again. */
  rest() {
    this.resting = true;
    this.signSeen = this.stays = false;
    this.refused = this.pointer = null;
    this.notice = "";
    return this.putBack().catch(() => {});
  }
}

/** The window meant: by its title or number where one is given, else the app's own front one. */
export function chooseWindow(app, windows, wanted) {
  if (!windows?.length) throw new SkyError("no_window", `${app.displayName} has no window. ${INSTEAD}`);
  const list = windows.map((one) => `${JSON.stringify(one.title)} (${one.id})`).join(", ");
  if (wanted == null) return windows.find((one) => one.main) ?? windows.find((one) => one.state === "open") ?? windows[0];
  if (typeof wanted === "number") {
    const found = windows.find((one) => one.id === wanted);
    if (found) return found;
  } else if (typeof wanted === "string" && wanted) {
    const low = wanted.toLowerCase();
    for (const fits of [(title) => title === wanted, (title) => title.toLowerCase() === low, (title) => title.toLowerCase().includes(low)]) {
      const found = windows.filter((one) => fits(one.title));
      if (found.length === 1) return found[0];
      if (found.length) throw new SkyError("ambiguous_match", `Several windows of ${app.displayName} have that title. Name one by its number: ${list}.`);
    }
  } else throw new SkyError("invalid_argument", "window takes a window's title or its number");
  throw new SkyError("no_window", `${app.displayName} has no window ${JSON.stringify(wanted)}. It has: ${list}.`);
}
