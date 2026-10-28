/** Layout key resolution shared with the macOS driver's UCKeyTranslate path. */
import { toMacCombo } from "./keys.mjs";

const MODIFIERS = [0, 2, 8, 10];

export function glyphOf(name) {
  switch (String(name ?? "").toLowerCase()) {
    case "minus":
    case "-":
      return "-";
    case "equal":
    case "=":
      return "=";
    case "slash":
    case "/":
      return "/";
    case "backslash":
    case "\\":
      return "\\";
    case "comma":
    case ",":
      return ",";
    case "period":
    case ".":
      return ".";
    case "semicolon":
    case ";":
      return ";";
    case "quote":
    case "'":
      return "'";
    case "grave":
    case "`":
      return "`";
    case "leftbracket":
    case "[":
      return "[";
    case "rightbracket":
    case "]":
      return "]";
    case "plus":
    case "+":
      return "+";
    default:
      return [...String(name ?? "")].length === 1 ? String(name) : null;
  }
}

export function translateLayout(table, code, modifier) {
  const row = table?.[code] ?? table?.[String(code)];
  if (!row) return null;
  const text = row[modifier] ?? row[String(modifier)];
  if (text == null || text === "") return null;
  return String(text);
}

/** First hit wins: none, then shift, then option, then shift+option, across keycodes 0..127. */
export function lookupGlyph(table, glyph) {
  for (const modifier of MODIFIERS) {
    for (let code = 0; code < 128; code += 1) {
      if (translateLayout(table, code, modifier) === glyph) return { code, modifier };
    }
  }
  return null;
}

function modifierState(flags) {
  return (flags.includes("maskShift") ? 2 : 0) | (flags.includes("maskAlternate") ? 8 : 0);
}

function isAsciiLetterOrDigit(name) {
  return name.length === 1 && name.charCodeAt(0) < 128 && /[0-9a-z]/i.test(name);
}

/**
 * Character a press_key spec inserts on `table`.
 * No explicit shift/option: the glyph itself, located on the layout when a key produces it.
 * shift+7 uses that physical key. shift+slash shifts the key that produces "/".
 * A glyph the layout does not produce is unicode insertion.
 */
export function producedCharacter(spec, table) {
  const combo = toMacCombo(spec);
  if (combo.keys.length !== 1) return null;
  if (combo.flags.includes("maskCommand") || combo.flags.includes("maskControl")) return null;
  const key = combo.keys[0];
  const glyph = glyphOf(key.name);
  if (!glyph) return null;
  const state = modifierState(combo.flags);
  if (state !== 0) {
    if (isAsciiLetterOrDigit(key.name) && key.code != null) {
      const text = translateLayout(table, key.code, state);
      if (!text) return null;
      return { text, code: key.code, modifier: state, unicode: false };
    }
    const hit = lookupGlyph(table, glyph);
    if (hit) {
      const text = translateLayout(table, hit.code, state);
      if (!text) return null;
      return { text, code: hit.code, modifier: state, unicode: false };
    }
    if (key.code != null) {
      const text = translateLayout(table, key.code, state);
      if (!text) return null;
      return { text, code: key.code, modifier: state, unicode: false };
    }
    return null;
  }
  const hit = lookupGlyph(table, glyph);
  if (!hit) return { text: glyph, unicode: true };
  return { text: glyph, code: hit.code, modifier: hit.modifier, unicode: false };
}
