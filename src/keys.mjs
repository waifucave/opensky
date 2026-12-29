/** xdotool-style names are the package's canonical key spelling. */
import { SkyError } from "./errors.mjs";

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
  ["equal", "equal"],
  ["equals", "equal"],
  ["comma", "comma"],
  ["period", "period"],
  ["dot", "period"],
  ["slash", "slash"],
  ["backslash", "backslash"],
  ["semicolon", "semicolon"],
  ["quote", "quote"],
  ["grave", "grave"],
  ["leftbracket", "leftbracket"],
  ["rightbracket", "rightbracket"],
  ["kp_enter", "KP_Enter"],
  ["keypad_enter", "KP_Enter"],
  ["keypadenter", "KP_Enter"],
  ["kp_plus", "KP_Add"],
  ["kp_add", "KP_Add"],
  ["kp_minus", "KP_Subtract"],
  ["kp_subtract", "KP_Subtract"],
  ["kp_multiply", "KP_Multiply"],
  ["kp_divide", "KP_Divide"],
  ["kp_decimal", "KP_Decimal"],
  ["kp_equal", "KP_Equal"],
  ["kp_equals", "KP_Equal"],
]);

/** Glyphs that are shift plus another key on a US keyboard. "+" is the keypad plus key. */
const SHIFTED_CHARS = new Map([
  ["!", "1"], ["@", "2"], ["#", "3"], ["$", "4"], ["%", "5"],
  ["^", "6"], ["&", "7"], ["*", "8"], ["(", "9"], [")", "0"],
  ["_", "minus"], ["{", "leftbracket"], ["}", "rightbracket"], ["|", "backslash"],
  [":", "semicolon"], ["\"", "quote"], ["<", "comma"], [">", "period"], ["?", "slash"],
  ["~", "grave"],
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
  ["plus", "+"],
  ["minus", "-"],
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
  ["Caps_Lock", 57], ["Insert", 114],
  ["F1", 122], ["F2", 120], ["F3", 99], ["F4", 118], ["F5", 96], ["F6", 97],
  ["F7", 98], ["F8", 100], ["F9", 101], ["F10", 109], ["F11", 103], ["F12", 111],
  ["minus", 27], ["-", 27],
  ["equal", 24], ["=", 24],
  ["plus", 69], ["+", 69],
  ["leftbracket", 33], ["[", 33],
  ["rightbracket", 30], ["]", 30],
  ["quote", 39], ["'", 39],
  ["semicolon", 41], [";", 41],
  ["backslash", 42], ["\\", 42],
  ["comma", 43], [",", 43],
  ["slash", 44], ["/", 44],
  ["period", 47], [".", 47],
  ["grave", 50], ["`", 50],
  ["KP_Enter", 76],
  ["KP_0", 82], ["KP_1", 83], ["KP_2", 84], ["KP_3", 85], ["KP_4", 86],
  ["KP_5", 87], ["KP_6", 88], ["KP_7", 89], ["KP_8", 91], ["KP_9", 92],
  ["KP_Equal", 81],
  ["KP_Decimal", 65],
  ["KP_Multiply", 67],
  ["KP_Add", 69],
  ["KP_Divide", 75],
  ["KP_Subtract", 78],
]);

const WINDOWS_VK = new Map([
  ["ctrl", 0x11], ["alt", 0x12], ["shift", 0x10], ["super", 0x5b],
  ["Return", 0x0d], ["Tab", 0x09], ["space", 0x20], ["BackSpace", 0x08],
  ["Escape", 0x1b], ["Delete", 0x2e], ["Home", 0x24], ["End", 0x23],
  ["Page_Up", 0x21], ["Page_Down", 0x22], ["Left", 0x25], ["Up", 0x26],
  ["Right", 0x27], ["Down", 0x28], ["Insert", 0x2d], ["Caps_Lock", 0x14],
  ["plus", 0x6b], ["minus", 0x6d],
]);

const MODIFIERS = new Set(["ctrl", "alt", "shift", "super"]);

/** Character names. Mac inserts the character; Linux xdotool keeps the X name. */
const CHARACTER_NAMES = new Map([
  ["question", "?"],
  ["exclam", "!"],
  ["exclamation", "!"],
  ["colon", ":"],
  ["at", "@"],
  ["numbersign", "#"],
  ["hash", "#"],
  ["dollar", "$"],
  ["percent", "%"],
  ["asciicircum", "^"],
  ["caret", "^"],
  ["ampersand", "&"],
  ["asterisk", "*"],
  ["parenleft", "("],
  ["parenright", ")"],
  ["underscore", "_"],
  ["braceleft", "{"],
  ["braceright", "}"],
  ["bar", "|"],
  ["less", "<"],
  ["greater", ">"],
  ["asciitilde", "~"],
  ["quotedbl", "\""],
  ["apostrophe", "'"],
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

function rawParts(spec) {
  const text = String(spec).trim();
  if (text === "+") return ["+"];
  const parts = [];
  let current = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char !== "+") {
      current += char;
      continue;
    }
    if (current) {
      parts.push(current);
      current = "";
      continue;
    }
    parts.push("+");
  }
  if (current) parts.push(current);
  return parts;
}

export function splitCombo(spec, options = {}) {
  const usShifted = options.usShifted !== false;
  const out = [];
  const push = (key) => {
    if (MODIFIERS.has(key) && out.includes(key)) return;
    out.push(key);
  };
  for (const part of rawParts(spec)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const shifted = usShifted ? SHIFTED_CHARS.get(trimmed) : undefined;
    if (shifted) {
      push("shift");
      push(canonicalKey(shifted));
      continue;
    }
    push(canonicalKey(trimmed));
  }
  return out;
}

export function toXdotoolCombo(spec) {
  return splitCombo(spec).join("+");
}

/** A lone uppercase letter is shift+letter. Computer-tool key names such as "C" stay lowercase until this step. */
export function normalizeKeySpec(spec) {
  const text = String(spec ?? "").trim();
  if (/^[A-Z]$/.test(text)) return `shift+${text.toLowerCase()}`;
  return toXdotoolCombo(text);
}

export function toPlaywrightCombo(spec) {
  return splitCombo(normalizeKeySpec(spec)).map((key) => PLAYWRIGHT.get(key) ?? (key.length === 1 ? key : key)).join("+");
}

export function toMacCombo(spec) {
  const text = String(spec ?? "").trim();
  const normalized = /^[A-Z]$/.test(text) ? `shift+${text.toLowerCase()}` : text;
  const parts = splitCombo(normalized, { usShifted: false });
  const flags = [];
  const keys = [];
  for (const part of parts) {
    if (part === "ctrl") flags.push("maskControl");
    else if (part === "alt") flags.push("maskAlternate");
    else if (part === "shift") flags.push("maskShift");
    else if (part === "super") flags.push("maskCommand");
    else {
      const named = CHARACTER_NAMES.get(part.toLowerCase());
      const keyName = named ?? part;
      const code = MAC_CODES.get(keyName);
      if (code == null) {
        if ([...keyName].length === 1) {
          keys.push({ name: keyName });
          continue;
        }
        throw new SkyError("key_not_found", `keyNotFound(${JSON.stringify(part)})`);
      }
      keys.push({ name: keyName, code });
    }
  }
  if (!keys.length && !flags.length) {
    throw new SkyError("key_not_found", `keyNotFound(${JSON.stringify(String(spec))})`);
  }
  return { flags, keys };
}

export function toWindowsCombo(spec) {
  const parts = splitCombo(spec);
  const modifiers = [];
  const keys = [];
  for (const part of parts) {
    if (MODIFIERS.has(part)) {
      modifiers.push({ name: part, vk: WINDOWS_VK.get(part) });
    } else {
      const letter = part.length === 1 ? part.toUpperCase().charCodeAt(0) : null;
      keys.push({ name: part, vk: WINDOWS_VK.get(part) ?? letter });
    }
  }
  return { modifiers, keys };
}

/** A time in milliseconds as seconds, no longer than one may last: above 30 the next function would take it for milliseconds again. */
export function secondsOf(ms) {
  return Math.min((ms ?? 0) / 1000, 10);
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
