const JS_FIELDS = ["title", "code", "timeout_ms"];
const TURN_FIELDS = ["hook_event_name", "session_id", "turn_id"];

function quoted(value) {
  return `\`${value}\``
}

function typeName(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "floating point";
  return typeof value;
}

function literal(value) {
  if (typeof value === "string") return JSON.stringify(value);
  return `\`${value}\``;
}

export class InvalidParams extends Error {
  constructor(message) {
    super(message);
    this.name = "Error";
    this.rpcCode = -32602;
  }
}

function unknownField(tool, key, fields) {
  if (!fields.length) return `${tool}: unknown field ${quoted(key)}, there are no fields`;
  const list = fields.map((field) => quoted(field)).join(", ");
  return `${tool}: unknown field ${quoted(key)}, expected one of ${list}`;
}

function rejectUnknown(tool, args, fields) {
  if (args == null || typeof args !== "object" || Array.isArray(args)) {
    throw new InvalidParams(`${tool}: invalid type: ${typeName(args)} ${literal(args)}, expected a map`);
  }
  for (const key of Object.keys(args)) {
    if (!fields.includes(key)) throw new InvalidParams(unknownField(tool, key, fields));
  }
}

function requireString(tool, args, key) {
  if (!Object.hasOwn(args, key)) throw new InvalidParams(`${tool}: missing field ${quoted(key)}`);
  const value = args[key];
  if (typeof value !== "string") {
    throw new InvalidParams(`${tool}: invalid type: ${typeName(value)} ${literal(value)}, expected a string`);
  }
  if (value.length < 1) {
    if (tool === "turn_ended") {
      throw new InvalidParams("turn_ended requires non-empty event, session, and turn IDs");
    }
    throw new InvalidParams(`${tool}: ${key} must be non-empty`);
  }
  return value;
}

export function validateToolArgs(name, args) {
  const input = args ?? {};
  if (name === "js") {
    rejectUnknown("js", input, JS_FIELDS);
    if (!Object.hasOwn(input, "code")) throw new InvalidParams("js: missing field `code`");
    if (input.code === null) throw new InvalidParams("js: invalid type: null, expected a string");
    if (input.code === "") return { ...input, emptyCode: true };
    requireString("js", input, "code");
    if (Object.hasOwn(input, "title")) requireString("js", input, "title");
    if (Object.hasOwn(input, "timeout_ms")) {
      const value = input.timeout_ms;
      if (typeof value !== "number" || !Number.isInteger(value)) {
        throw new InvalidParams(`js: invalid type: ${typeName(value)} ${literal(value)}, expected a nonzero u64`);
      }
      if (value <= 0) throw new InvalidParams(`js: invalid value: integer ${quoted(value)}, expected a nonzero u64`);
    }
    return input;
  }
  if (name === "js_reset") {
    rejectUnknown("js_reset", input, []);
    return input;
  }
  if (name === "turn_ended") {
    rejectUnknown("turn_ended", input, TURN_FIELDS);
    requireString("turn_ended", input, "hook_event_name");
    requireString("turn_ended", input, "session_id");
    requireString("turn_ended", input, "turn_id");
    return input;
  }
  if (name === "js_add_node_module_dir") {
    rejectUnknown("js_add_node_module_dir", input, ["path"]);
    requireString("js_add_node_module_dir", input, "path");
    return input;
  }
  return input;
}
