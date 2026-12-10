import { inspect } from "node:util";

const INSPECT = {
  colors: false,
  maxArrayLength: 100,
  maxStringLength: 20_000,
  customInspect: false,
  showHidden: false,
};

// Engines list Object.prototype in different orders. This is the order the
// reference output uses; names it does not know keep the engine's order after it.
const OBJECT_PROTOTYPE_ORDER = [
  "__defineGetter__", "__defineSetter__", "hasOwnProperty", "__lookupGetter__", "__lookupSetter__",
  "isPrototypeOf", "propertyIsEnumerable", "toString", "valueOf", "toLocaleString",
];

function orderedNames(proto) {
  const names = Object.getOwnPropertyNames(proto);
  if (Object.getPrototypeOf(proto) !== null || proto.constructor?.name !== "Object") return names;
  const rank = (name) => {
    const at = OBJECT_PROTOTYPE_ORDER.indexOf(name);
    return at < 0 ? OBJECT_PROTOTYPE_ORDER.length : at;
  };
  return names.map((name, at) => ({ name, at })).sort((a, b) => rank(a.name) - rank(b.name) || a.at - b.at).map((item) => item.name);
}

function prototypeFunctions(proto) {
  return orderedNames(proto).filter((name) => {
    if (name === "constructor") return false;
    try {
      return typeof proto[name] === "function";
    } catch {
      return false;
    }
  });
}

/** One `proto0` clause. With its trailing newline the line is 358 characters. */
export function proto0Clause(proto = Object.prototype) {
  const body = prototypeFunctions(proto).map((name) => `${name}: ƒ ${name}`).join(", ");
  return `proto0: Object { ${body} }`;
}

export function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype) return true;
  if (!proto || Object.getPrototypeOf(proto) !== null) return false;
  const ctor = proto.constructor;
  return Boolean(ctor && ctor.name === "Object");
}

function renderChild(value, depth, seen, indent) {
  if (isPlainObject(value)) return renderPlain(value, depth, seen, indent);
  return inspect(value, { ...INSPECT, depth: Math.max(depth, 0), compact: false, breakLength: 80 });
}

function renderPlain(value, depth, seen, indent) {
  if (depth <= 0 || seen.has(value)) return inspect(value, { ...INSPECT, depth: 0 });
  seen.add(value);
  const pad = " ".repeat(indent);
  const inner = " ".repeat(indent + 2);
  const lines = [];
  for (const key of Object.keys(value)) {
    lines.push(`${inner}${key}: ${renderChild(value[key], depth - 1, seen, indent + 2)}`);
  }
  lines.push(`${inner}${proto0Clause(Object.getPrototypeOf(value))}`);
  return `{\n${lines.join(",\n")}\n${pad}}`;
}

/**
 * Prints plain objects the way the reference inspector does: own fields, then one
 * `proto0: Object { … }` line of the object's own Object.prototype functions.
 * Nothing is attached to the value.
 */
export function renderValue(value, depth = 6) {
  if (typeof value === "string") return value;
  if (!isPlainObject(value)) return inspect(value, { ...INSPECT, depth });
  return renderPlain(value, depth, new Set(), 0);
}
