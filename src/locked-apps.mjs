import { AsyncLocalStorage } from "node:async_hooks";
import { SkyError } from "./errors.mjs";

// One scope per awaited cua operation, even when a script makes several at once.
// Only the MOSS Mac dispatch creates one. No script argument sets the lock state.
const operations = new AsyncLocalStorage();
export const desktopOperation = () => operations.getStore();

const changed = () => new SkyError("lock_changed", "The Mac's lock state changed. Read the app again before acting.");
export const lockedRefusal = () => new SkyError("screen_locked", "The Mac is locked. Only app pictures, menus and opening an app are available until the person unlocks it.");
/** The host said no to this one while the Mac is locked. Not every app and act is refused then, so it says what goes on and what to ask for. */
export const lockedNotAllowed = () => new Error("The Mac is locked, and this isn't allowed while it is. Nothing was done. Until it is unlocked you can still look at an app that is allowed then (its window's picture and its menus), press an item in its menus and open it; nothing inside a window can be read, clicked or typed in. For anything else, ask the person to unlock the Mac.");

export async function desktopCall(sky, name, args, invoke) {
  const relevant = name === "getApp" || name === "screen" || (name === "app" && args.method !== "approve")
    || (name === "computer" && args.payload?.app);
  if (!relevant || sky.target !== "mac" || !sky.backend.lockState) return invoke();
  const state = await sky.backend.lockState();
  sky.refuseStopped();
  if (typeof state?.locked !== "boolean" || !state.stamp) throw changed();
  sky.observeLogin(state.stamp);
  const op = { ...state, name, method: args.method, payload: args.payload };
  return operations.run(op, invoke);
}

export function lockedMenu(sky, app, action) {
  const op = desktopOperation();
  if (!op?.locked || action !== "click" || op.method !== "click") return null;
  const p = op.payload ?? {};
  if (!Number.isInteger(p.element_index) || p.x != null || p.y != null || (p.mouse_button ?? "left") !== "left" ||
      (p.click_count ?? 1) !== 1 || p.key || (p.duration ?? 0) !== 0) return null;
  const menu = sky.lockedMenus.get(app.id)?.get(p.element_index);
  return menu && menu.pid === app.pid && menu.stamp === op.stamp ? menu : null;
}

// A card or another session's app operation could have taken some time.
export async function checkLogin(sky) {
  const op = desktopOperation();
  if (!op) return;
  sky.refuseStopped();
  const now = await sky.backend.lockState();
  sky.refuseStopped();
  if (now.stamp !== op.stamp || now.locked !== op.locked || sky.loginStamp !== op.stamp) throw changed();
}

// Only a host that says `locked` gets here, and it asks the person to unlock the Mac when an act needs that. Without this line a model that had only looked
// asked the person in words, and the host's own card never came.
const TO_UNLOCK = "If the task needs that, don't ask the person in words: try it (a click on the picture, or cua.screen), and they get a card that unlocks the Mac.";

export function menuText(sky, result, picture, table) {
  const { app, menus, title } = result;
  const entries = new Map();
  const lines = [
    picture
      ? "The Mac is locked. Here are the window picture and the app's menus. Until it is unlocked, you cannot read elements, click or type inside the window. " + TO_UNLOCK
      : "The Mac is locked. Only the app's menus are listed. You can ask for a window picture, but cannot read elements, click or type inside the window until it is unlocked. " + TO_UNLOCK,
    "Window: " + JSON.stringify(title || "") + ", App: " + app.displayName + ".",
  ];
  let length = 0;
  for (const item of menus) {
    const number = table.nextId++;
    const line = number + " menu item " + JSON.stringify(item.names.join(" > ")) + (item.enabled ? "" : " (disabled)");
    length += line.length + 1;
    if (length > 15000) { lines.push("Only part of the menu list fits."); break; }
    lines.push(line);
    if (item.enabled) entries.set(number, { pid: app.pid, stamp: result.stamp, item });
  }
  sky.lockedMenus.set(app.id, entries);
  return lines.join("\n");
}
