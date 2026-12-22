import { readFileSync } from "node:fs";
import { CONFIRMATION_CATEGORIES } from "../policy.mjs";
import * as TEXT from "./text.mjs";

/**
 * The two hosts share one kernel, one set of calls and one text module (text.mjs).
 * MOSS mode: two tools, no approval prompts of its own, and the browser attach (the user's browser
 * through Winter for Chrome) wired by the session. The host app decides who may call a tool; the
 * confirmation categories in policy.mjs stay as they are.
 * Codex mode: the plugin's four tools, an approval prompt per app, and a Browsers section.
 */

export const HOST_CODEX = "codex";
export const HOST_MOSS = "moss";

export function resolveHost(flag, env = process.env) {
  const wanted = String(flag === true || flag == null ? env.OPENSKY_HOST ?? "" : flag).trim().toLowerCase();
  if (wanted === "" || wanted === HOST_CODEX) return HOST_CODEX;
  if (wanted === HOST_MOSS) return HOST_MOSS;
  throw new Error(`Unknown host "${wanted}". Use "moss" or leave it out.`);
}

let cachedVersion = null;
export function packageVersion() {
  if (!cachedVersion) {
    cachedVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
  }
  return cachedVersion;
}

export const MOSS_BROWSER_MESSAGE = "The browser service is not available here. For web pages use cua.browsers.get(\"extension\").";

export const MOSS_SERVER_INSTRUCTIONS = TEXT.SERVER_INSTRUCTIONS;

export const MOSS_JS_DESCRIPTION = TEXT.JS_DESCRIPTION;

export function confirmationLabels() {
  return { ...TEXT.CATEGORY_LABELS };
}

function labelsFor(mode) {
  return CONFIRMATION_CATEGORIES.filter((item) => item.mode === mode).map((item) => TEXT.CATEGORY_LABELS[item.id] ?? item.id);
}

/** The level at which MOSS's bots run fully automatic, as `_meta["moss/level"]` of a call and a key of the description. */
export const LEVEL_AUTOMATIC = "automatic";
export const LEVEL_META = "moss/level";
export const DESCRIPTION_BY_LEVEL_META = "moss/descriptionByLevel";

/**
 * At the automatic level the bot asks first only about these categories of policy.mjs; the rest go ahead. A password
 * change is an ask here, not a hand-off; getting around a safety barrier stays with the person.
 */
export const AUTOMATIC_ASK_FIRST = [
  "financial_transaction",
  "send_or_publish",
  "social_reaction",
  "edit_public_text",
  "delete_data",
  "change_account_access",
  "password_change_submit",
];
export const AUTOMATIC_HAND_OFF = ["bypass_safety_barrier"];

/** The level a call names in its `_meta`: "automatic" selects the short list; anything else or nothing is the full one. */
export function levelOfMeta(meta) {
  return meta && typeof meta === "object" && meta[LEVEL_META] === LEVEL_AUTOMATIC ? LEVEL_AUTOMATIC : undefined;
}

function automaticLabels(ids) {
  return ids.map((id) => TEXT.CATEGORY_LABELS[id] ?? id);
}

/** The short confirmation section, for a bot at the automatic level. */
export function automaticConfirmationParagraph() {
  return TEXT.automaticConfirmationText({ handoff: automaticLabels(AUTOMATIC_HAND_OFF), confirm: automaticLabels(AUTOMATIC_ASK_FIRST) });
}

export function confirmationParagraph() {
  return TEXT.confirmationText({
    handoff: labelsFor("handoff"),
    confirm: labelsFor("confirm"),
    preapproval: labelsFor("preapproval"),
    allow: labelsFor("allow"),
  });
}

/** MOSS mode's confirmation section for a level: the short one at "automatic", the full one for any other value or none. */
export function mossConfirmationFor(level) {
  return level === LEVEL_AUTOMATIC ? automaticConfirmationParagraph() : confirmationParagraph();
}

export function mossGuide(level) {
  return TEXT.guideText({ confirmation: mossConfirmationFor(level) });
}

/**
 * The guide for a host: MOSS mode's, or Codex mode's with its own rules and the Browsers section. In MOSS mode `level` picks
 * the short confirmation section ("automatic") or the full one; Codex mode never reads it.
 */
export function guideFor(host, { level } = {}) {
  if (host === HOST_MOSS) return mossGuide(level);
  return TEXT.guideText({ confirmation: confirmationParagraph(), host: HOST_CODEX });
}

export const SERVER_INSTRUCTIONS = TEXT.SERVER_INSTRUCTIONS;

function jsTool() {
  return {
    name: "js",
    description: MOSS_JS_DESCRIPTION,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: { type: "string", description: TEXT.CODE_FIELD },
        timeout_ms: {
          type: "integer",
          minimum: 1,
          description: TEXT.TIMEOUT_FIELD,
        },
        title: { type: "string", minLength: 1, maxLength: 80, description: TEXT.TITLE_FIELD },
      },
    },
  };
}

const CODEX_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

/** Codex mode's tools. turn_ended is for the plugin's hooks and hidden from the model. */
export function codexTools() {
  return [
    { ...jsTool(), annotations: { ...CODEX_ANNOTATIONS } },
    {
      name: "js_add_node_module_dir",
      description: TEXT.ADD_MODULE_DIR_DESCRIPTION,
      annotations: { ...CODEX_ANNOTATIONS },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["path"],
        properties: {
          path: { type: "string", minLength: 1, description: TEXT.ADD_MODULE_DIR_FIELD },
        },
      },
    },
    {
      name: "js_reset",
      description: TEXT.CODEX_JS_RESET_DESCRIPTION,
      annotations: { ...CODEX_ANNOTATIONS },
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "turn_ended",
      description: TEXT.TURN_ENDED_DESCRIPTION,
      annotations: { idempotentHint: true },
      _meta: { ui: { visibility: [] } },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["hook_event_name", "session_id", "turn_id"],
        properties: {
          hook_event_name: { type: "string", minLength: 1 },
          session_id: { type: "string", minLength: 1 },
          turn_id: { type: "string", minLength: 1 },
        },
      },
    },
  ];
}

/**
 * MOSS mode's `js` description: the shared description followed by the whole guide, so every session that is given the tool
 * list has what it needs to use `js` well (one server process serves all of them, and only the first call of the day gets the
 * guide in its reply). `level` picks the short ask-first section ("automatic") or the full one.
 */
export function mossJsDescription(level) {
  return `${MOSS_JS_DESCRIPTION}\n\n${mossGuide(level)}`;
}

/**
 * What a MOSS host that reads `_meta` is told of the js tool at each approval level: the description with the short
 * ask-first section at "automatic", and with the full one for every other level ("*"). The plain `description` is the
 * full text too, for a reader that ignores `_meta`. Each text is held under 8192 characters. Codex mode keeps the shared
 * description alone.
 */
export function mossDescriptionByLevel() {
  return {
    [LEVEL_AUTOMATIC]: mossJsDescription(LEVEL_AUTOMATIC),
    "*": mossJsDescription(),
  };
}

export function mossTools() {
  return [
    {
      name: "js",
      description: mossJsDescription(),
      _meta: { [DESCRIPTION_BY_LEVEL_META]: mossDescriptionByLevel() },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["code"],
        properties: {
          code: { type: "string", description: TEXT.CODE_FIELD },
          timeout_ms: {
            type: "integer",
            minimum: 1,
            description: TEXT.TIMEOUT_FIELD,
          },
          title: { type: "string", minLength: 1, maxLength: 80, description: TEXT.TITLE_FIELD },
        },
      },
    },
    {
      name: "js_reset",
      description: TEXT.JS_RESET_DESCRIPTION,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
  ];
}
