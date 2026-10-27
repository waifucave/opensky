/** xdotool-style names are the package's canonical key spelling. */

const ALIASES = new Map([
  ["ctrl", "ctrl"],
  ["control", "ctrl"],
  ["alt", "alt"],
  ["option", "alt"],
  ["shift", "shift"],
  ["super", "super"],
  ["meta", "super"],
  ["cmd", "super"],
  ["command", "super"],
  ["win", "super"],
  ["windows", "super"],
  ["enter", "Return"],
  ["return", "Return"],
  ["esc", "Escape"],
  ["escape", "Escape"],
  ["tab", "Tab"],
  ["space", "space"],
  ["backspace", "BackSpace"],
  ["bksp", "BackSpace"],
  ["delete", "Delete"],
  ["del", "Delete"],
  ["home", "Home"],
  ["end", "End"],
  ["pageup", "Page_Up"],
  ["page_up", "Page_Up"],
  ["pagedown", "Page_Down"],
  ["page_down", "Page_Down"],
  ["up", "Up"],
  ["down", "Down"],
  ["left", "Left"],
  ["right", "Right"],
  ["arrowup", "Up"],
  ["arrowdown", "Down"],
  ["arrowleft", "Left"],
  ["arrowright", "Right"],
  ["capslock", "Caps_Lock"],
  ["caps_lock", "Caps_Lock"],
  ["insert", "Insert"],
  ["plus", "plus"],
  ["minus", "minus"],
]);

const PLAYWRIGHT = new Map([
  ["ctrl", "Control"],
  ["alt", "Alt"],
  ["shift", "Shift"],
  ["super", "Meta"],
  ["Return", "Enter"],
  ["Escape", "Escape"],
  ["Tab", "Tab"],
  ["space", "Space"],
  ["BackSpace", "Backspace"],
  ["Delete", "Delete"],
  ["Home", "Home"],
  ["End", "End"],
  ["Page_Up", "PageUp"],
  ["Page_Down", "PageDown"],
  ["Up", "ArrowUp"],
  ["Down", "ArrowDown"],
  ["Left", "ArrowLeft"],
  ["Right", "ArrowRight"],
  ["Caps_Lock", "CapsLock"],
  ["Insert", "Insert"],
]);

const MAC_CODES = new Map([
  ["a", 0], ["b", 11], ["c", 8], ["d", 2], ["e", 14], ["f", 3], ["g", 5],
  ["h", 4], ["i", 34], ["j", 38], ["k", 40], ["l", 37], ["m", 46], ["n", 45],
  ["o", 31], ["p", 35], ["q", 12], ["r", 15], ["s", 1], ["t", 17], ["u", 32],
  ["v", 9], ["w", 13], ["x", 7], ["y", 16], ["z", 6],
  ["0", 29], ["1", 18], ["2", 19], ["3", 20], ["4", 21], ["5", 23], ["6", 22],
  ["7", 26], ["8", 28], ["9", 25],
  ["Return", 36], ["Tab", 48], ["space", 49], ["BackSpace", 51], ["Escape", 53],
  ["Delete", 117], ["Home", 115], ["End", 119], ["Page_Up", 116], ["Page_Down", 121],
  ["Left", 123], ["Right", 124], ["Down", 125], ["Up", 126],
  ["F1", 122], ["F2", 120], ["F3", 99], ["F4", 118], ["F5", 96], ["F6", 97],
  ["F7", 98], ["F8", 100], ["F9", 101], ["F10", 109], ["F11", 103], ["F12", 111],
]);

const WINDOWS_VK = new Map([
  ["ctrl", 0x11], ["alt", 0x12], ["shift", 0x10], ["super", 0x5b],
  ["Return", 0x0d], ["Tab", 0x09], ["space", 0x20], ["BackSpace", 0x08],
  ["Escape", 0x1b], ["Delete", 0x2e], ["Home", 0x24], ["End", 0x23],
  ["Page_Up", 0x21], ["Page_Down", 0x22], ["Left", 0x25], ["Up", 0x26],
  ["Right", 0x27], ["Down", 0x28], ["Insert", 0x2d], ["Caps_Lock", 0x14],
]);

export function canonicalKey(name) {
  const text = String(name ?? "").trim();
  if (!text) throw new Error("Empty key name");
  if (/^KP_\d$/.test(text) || /^kp_\d$/.test(text)) return `KP_${text.slice(-1)}`;
  if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(text)) return text.toUpperCase();
  const alias = ALIASES.get(text.toLowerCase());
  if (alias) return alias;
  if (text.length === 1) return text.toLowerCase();
  return text;
}

export function splitCombo(spec) {
  return String(spec)
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean)
    .map(canonicalKey);
}

export function toXdotoolCombo(spec) {
  return splitCombo(spec).join("+");
}

export function toPlaywrightCombo(spec) {
  return splitCombo(spec).map((key) => PLAYWRIGHT.get(key) ?? (key.length === 1 ? key : key)).join("+");
}

export function toMacCombo(spec) {
  const parts = splitCombo(spec);
  const flags = [];
  const keys = [];
  for (const part of parts) {
    if (part === "ctrl") flags.push("maskControl");
    else if (part === "alt") flags.push("maskAlternate");
    else if (part === "shift") flags.push("maskShift");
    else if (part === "super") flags.push("maskCommand");
    else keys.push({ name: part, code: MAC_CODES.get(part) ?? null });
  }
  return { flags, keys };
}

export function toWindowsCombo(spec) {
  const parts = splitCombo(spec);
  const modifiers = [];
  const keys = [];
  for (const part of parts) {
    if (["ctrl", "alt", "shift", "super"].includes(part)) {
      modifiers.push({ name: part, vk: WINDOWS_VK.get(part) });
    } else {
      const letter = part.length === 1 ? part.toUpperCase().charCodeAt(0) : null;
      keys.push({ name: part, vk: WINDOWS_VK.get(part) ?? letter });
    }
  }
  return { modifiers, keys };
}

/** Numbers above 30 are milliseconds. Smaller numbers are seconds. Capped at 10s. */
export function durationSeconds(value) {
  if (value == null) return 0;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`Invalid duration ${value}`);
  }
  const seconds = number > 30 ? number / 1000 : number;
  return Math.min(seconds, 10);
}

export const MAC_KEYCODES = MAC_CODES;
export const WINDOWS_VKEYS = WINDOWS_VK;
