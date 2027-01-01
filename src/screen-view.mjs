import { SkyError } from "./errors.mjs";

// The counter is shared so a number from another session can never refer to a local
// picture. Only geometry is kept, for at most 50 pictures per session.
const HISTORY = 50;
let serial = 0;
/** The number of the next picture, of a display or of one window. */
export const nextPicture = () => ++serial;
/** A driver's picture of a window that isn't shown: what it drew last, which nobody may take for what is there now. */
const OLD_PICTURE = { minimized: "the window is minimised", hidden: "the app is hidden", elsewhere: "the window is not on the screen", covered: "other windows cover all of it, and a browser doesn't draw then" };
export const oldPicture = (why) => `This picture may be old: ${OLD_PICTURE[why] ?? "the window isn't shown"}. It shows what the window drew last; its list of elements is up to date.`;
const stale = () => new SkyError("screen_changed", "Unknown or changed view. Use [x,y,view] from a picture of the current display or take a new one.");

export function sameDisplay(a, b) {
  return Boolean(a && b && ["id", "x", "y", "width", "height", "scale"].every((key) => a[key] === b[key]));
}

function rectangle(area, display) {
  if (!Array.isArray(area) || area.length !== 4 || !Array.from(area).every(Number.isSafeInteger)) {
    throw new SkyError("invalid_argument", "area needs [x,y,width,height] in whole-display pixels");
  }
  const [x, y, width, height] = area;
  if (x < 0 || y < 0 || width < 2 || height < 2 || x + width > display.width || y + height > display.height) {
    throw new SkyError("out_of_bounds", "Keep the area inside the display and at least 2 by 2 pixels.");
  }
  return { x, y, width, height };
}

// A whole picture keeps its historical dimensions. Spend up to a megapixel on extra
// detail in a crop, never enlarge past backing pixels or shrink below one pixel per point.
export function pictureSize(display, area) {
  if (!area) return { width: display.width, height: display.height };
  const scale = Math.max(1, Math.min(display.scale ?? 1, Math.sqrt(1_000_000 / (area.width * area.height)),
    display.width / area.width, display.height / area.height));
  return { width: Math.round(area.width * scale), height: Math.round(area.height * scale) };
}

export class ScreenView {
  frame = null;
  frames = new Map();
  lock = null;
  notice = "";
  numbered = false;
  revision = 0;
  /** How often its use of the screen was ended. */
  ends = 0;
  /** The windows it works on (screen-window.mjs), by their number. A runtime reset and a turn's end leave them, as they leave the pictures. */
  windows = new Map();
  /** Pictures up to this number are from an earlier use of the screen. */
  since = 0;

  clear(reason) {
    if (this.lock) this.notice = "Area unlocked (" + reason + "). ";
    if (reason === "display changed") this.numbered = true;
    this.lock = null;
    this.frame = null;
    this.revision++;
  }

  // An end of use (MOSS sends one with every turn's end) drops the lock and the current picture. The pictures
  // keep their numbers: a display that stayed as it was still maps them. Any other end forgets them.
  end(reason) {
    this.ends++;
    this.clear(reason);
    if (reason === "screen use ended") this.since = serial;
    else this.frames.clear();
    this.numbered = false;
  }

  checkUse(ends) {
    if (this.ends !== ends) throw new Error("The use of the screen was ended meanwhile. Look again if you still need it.");
  }

  // A state read can supply the initial display. It must never silently turn a crop point
  // back into a full-display point. Numbered elements use the tree, independently of this.
  state(displays, display) {
    this.checkLayout(displays);
    if (this.frame && !sameDisplay(this.frame.display, display)) {
      // The list names another display. Keep pictures and locks, but don't
      // send an ambiguous bare pair to the previous display.
      if (!this.numbered) this.revision++;
      this.numbered = true;
    }
    if (!this.frame && this.changedDisplay(display)) this.numbered = true;
    if (!this.frame && !this.numbered) this.frame = { display: { ...display }, index: displays.indexOf(display), ...pictureSize(display) };
  }

  // A runtime reset clears the current frame but keeps the pictures still in use.
  changedDisplay(display) {
    return [...this.frames.values()].some((frame) => frame.id > this.since && !sameDisplay(frame.display, display));
  }

  checkLayout(displays) {
    const present = (frame) => displays.some((display) => sameDisplay(display, frame.display));
    for (const [id, frame] of this.frames) {
      if (!present(frame)) {
        this.frames.delete(id);
        if (id > this.since) this.numbered = true;
      }
    }
    if (this.frame && !sameDisplay(this.frame.display, displays[this.frame.index])) this.clear("display changed");
  }

  plan(displays, fallback, { display: wanted, area, lock, legacy } = {}) {
    this.checkLayout(displays);
    if (lock != null && typeof lock !== "boolean") throw new SkyError("invalid_argument", "lock must be true or false");
    if (lock && area == null) throw new SkyError("missing_argument", "lock needs an area");
    // A locked area stays on its display, also when the app in front has gone to another one.
    const index = wanted ?? (this.lock ? this.frame.index : displays.indexOf(fallback));
    const display = displays[index];
    if (!Number.isInteger(index) || !display) throw new SkyError("no_display", "There is no display " + index + ", counted from 0");
    const switching = this.frame && this.frame.index !== index;
    const crop = area === undefined ? (switching ? null : this.lock?.area) : area === null ? null : rectangle(area, display);
    const size = pictureSize(display, crop);
    const source = crop ? { ...display, area: crop, output: size } : display;
    const revision = ++this.revision;
    return {
      source,
      publish: (image, more = "") => {
        if (revision !== this.revision) throw stale();
        if (image.width !== size.width || image.height !== size.height || (crop && !image.area)) {
          throw new SkyError("screenshot_failed", "The display did not return the requested picture. Look at the whole display again.");
        }
        if (switching) this.clear("display changed");
        else if (area === null) this.clear("reset");
        if (lock) this.lock = { area: crop };
        // Even when a crop falls out of the history, we cannot tell whether an
        // unlabelled pair was copied from it. Only a new use of the screen starts clean.
        this.numbered = !legacy && (this.numbered || Boolean(crop) || this.changedDisplay(display));
        const id = legacy ? undefined : nextPicture();
        this.frame = { id, display: { ...display }, index, crop, ...size };
        const notice = this.notice;
        this.notice = "";
        if (!id) return {};
        this.frames.set(id, this.frame);
        if (this.frames.size > HISTORY) this.frames.delete(this.frames.keys().next().value);
        const region = crop ? "Area [" + [crop.x, crop.y, crop.width, crop.height] + "] " +
          (this.lock?.area === crop ? "locked" : "once") + " on " : "Whole ";
        const outside = crop ? " For dialogs outside, getScreenshot({area:null})." : "";
        const caption = notice + region + "display " + index + " (" + display.width + "x" + display.height +
          "), picture " + size.width + "x" + size.height + ". Points [x,y," + id + "]." + outside + (typeof more === "function" ? more() : more) + "\n";
        return { id, caption };
      },
    };
  }

  /** Where a part of the screen is in the newest picture, as [x,y,width,height]; null where that doesn't show it. */
  place(box) {
    if (!this.frame) return null;
    const { display, crop, width, height } = this.frame;
    const area = crop ?? { x: 0, y: 0, width: display.width, height: display.height };
    const across = width / area.width, down = height / area.height;
    const left = Math.max(0, Math.round((box.x - display.x - area.x) * across)), top = Math.max(0, Math.round((box.y - display.y - area.y) * down));
    const right = Math.min(width, Math.round((box.x + box.width - display.x - area.x) * across)), bottom = Math.min(height, Math.round((box.y + box.height - display.y - area.y) * down));
    return right > left && bottom > top ? `[${[left, top, right - left, bottom - top]}]` : null;
  }

  point(target) {
    const bare = target.length === 2;
    if (bare && this.numbered) {
      const choices = [...this.frames.values()].reverse().map(({ id, crop, index, width, height }) => {
        const area = crop ? "area [" + [crop.x, crop.y, crop.width, crop.height] + "] on " : "whole ";
        return id + " " + area + "display " + index + " (" + width + "x" + height + ")";
      });
      if (!choices.length) throw stale();
      throw new SkyError("missing_argument", "Use [x,y,view] with the picture's number. Newest first: " + choices.join(", ") + ".");
    }
    const frame = bare ? this.frame : this.frames.get(target[2]);
    if (!bare && (target.length !== 3 || !frame)) throw stale();
    if (!frame) throw new SkyError("missing_argument", "Look at the screen first, with cua.screen.getScreenshot() or getState()");
    const [x, y] = target;
    if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) {
      throw new SkyError("out_of_bounds", "Coordinate " + x + "," + y + " is outside " + frame.width + "x" + frame.height);
    }
    const { display, crop } = frame;
    return {
      frame,
      x: display.x + (crop ? crop.x + x * crop.width / frame.width : x),
      y: display.y + (crop ? crop.y + y * crop.height / frame.height : y),
    };
  }

  check(frame, ends = this.ends) {
    if (ends !== this.ends) throw stale();
    if (frame.id ? this.frames.get(frame.id) !== frame : this.frame !== frame) throw stale();
  }
}
