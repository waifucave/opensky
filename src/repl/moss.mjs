import { readFileSync } from "node:fs";
import { CONFIRMATION_CATEGORIES } from "../policy.mjs";
import * as TEXT from "./text.mjs";

/**
 * The two hosts use the same kernel code, calls and text module (text.mjs).
 * MOSS mode: two tools, no approval prompts of its own, and the browser attaches (MOSS's
 * built-in browser, and the person's own through its extension) wired by the session. The host app decides who may call a tool; the
 * confirmation categories in policy.mjs stay as they are; MOSS mode groups them for its own guide.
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

export const MOSS_BROWSER_MESSAGE = "The browser service is not available here. For web pages use another tool.";

export const BROWSER_ONLY_MESSAGE = "Apps can't be used on this system. Work in a tab of MOSS's browser instead: cua.browsers.get(\"builtin\").";

const BROWSER_ONLY_JS_DESCRIPTION = `Run JavaScript that operates web pages for the user through the \`cua\` object: open a browser tab, read its numbered elements, look at a picture of it, then click, type, scroll or fill in fields. There are no native apps here; browser tabs are all there is.

Your code runs as an async module, so \`await\` works at the top level. State reads print on their own. Print anything else with \`nodeRepl.write(value)\`.

Names declared at the top level are kept for later calls; \`js_reset\` or a timeout clears them. A call stops after \`timeout_ms\`, 30 seconds unless you set it, and a timeout restarts the runtime. The first call, and the first after a reset, also returns a guide; read it before acting.`;

export const MOSS_SERVER_INSTRUCTIONS = TEXT.SERVER_INSTRUCTIONS;

export const BROWSER_ONLY_SERVER_INSTRUCTIONS = TEXT.BROWSER_ONLY_SERVER_INSTRUCTIONS;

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
 * At the automatic level the bot asks only about these categories of policy.mjs, and only when the person's own request
 * didn't ask for the step; the rest go ahead. A password change is such a step here, not a hand-off; getting around a safety barrier stays with the person.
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

/**
 * Below the automatic level, the person's own request is the yes for these categories of policy.mjs, which are otherwise asked
 * about every time (the terms of an app otherwise only during a sign-up).
 */
export const MOSS_COVERED_BY_REQUEST = [
  "install_software",
  "run_newly_downloaded_software",
  "install_browser_extension",
  "accept_terms_during_signup",
  "change_notification_subscription",
  "create_or_edit_reservation",
  "social_reaction",
];

/** The level a call names in its `_meta`: "automatic" selects the short list; anything else or nothing is the full one. */
export function levelOfMeta(meta) {
  return meta && typeof meta === "object" && meta[LEVEL_META] === LEVEL_AUTOMATIC ? LEVEL_AUTOMATIC : undefined;
}

function automaticLabels(ids) {
  return ids.map((id) => (id === "financial_transaction" ? TEXT.MOSS_CATEGORY_LABELS[id] : TEXT.CATEGORY_LABELS[id]) ?? id);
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

/** MOSS mode's full confirmation section: every category, with those of MOSS_COVERED_BY_REQUEST among the covered ones. */
export function mossFullConfirmationParagraph() {
  const label = (id) => TEXT.MOSS_CATEGORY_LABELS[id] ?? TEXT.CATEGORY_LABELS[id] ?? id;
  const rest = (mode) => CONFIRMATION_CATEGORIES.filter((item) => item.mode === mode && !MOSS_COVERED_BY_REQUEST.includes(item.id)).map((item) => label(item.id));
  return TEXT.confirmationText({
    handoff: rest("handoff"),
    confirm: rest("confirm"),
    preapproval: [...MOSS_COVERED_BY_REQUEST.map(label), ...rest("preapproval")],
    allow: rest("allow"),
    covered: TEXT.MOSS_COVERED,
    askHeading: "Ask first",
    ask: TEXT.MOSS_ASK,
  });
}

/** MOSS mode's confirmation section for a level: the short one at "automatic", the full one for any other value or none. */
export function mossConfirmationFor(level) {
  return level === LEVEL_AUTOMATIC ? automaticConfirmationParagraph() : mossFullConfirmationParagraph();
}

export function mossGuide(level, browserOnly = false, access = false, modules = true, extension = true) {
  return TEXT.guideText({ confirmation: mossConfirmationFor(level), browserOnly, access, modules, extension });
}

/**
 * The guide for a host: MOSS mode's, or Codex mode's with its own rules and the Browsers section. In MOSS mode `level` picks
 * the short confirmation section ("automatic") or the full one; Codex mode never reads it. `browserOnly` (MOSS mode on a
 * system with no native apps) gives the browser-only guide instead of the apps one; `modules: false` says that js has none.
 */
export function guideFor(host, { level, browserOnly, access, modules, extension } = {}) {
  if (host === HOST_MOSS) return mossGuide(level, browserOnly === true, access === true, modules !== false, extension !== false);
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
 * list has what it needs before its own first call. The first reply repeats it unless the host confirms this exact description and level.
 * `level` picks the short ask-first section ("automatic") or the full one.
 */
export function mossJsDescription(level, browserOnly = false, access = false, modules = true, extension = true) {
  return `${browserOnly ? BROWSER_ONLY_JS_DESCRIPTION : MOSS_JS_DESCRIPTION}\n\n${mossGuide(level, browserOnly, access, modules, extension)}`;
}

/**
 * Whether js gets modules and fetch. A host that has nothing around this process to hold what js may do with files,
 * programs and the network turns them off with OPENSKY_MODULES=off; js then has the `cua` calls and plain JavaScript.
 */
export function modulesEnv(env = process.env) {
  return String(env.OPENSKY_MODULES ?? "").trim().toLowerCase() !== "off";
}

/** Whether this process is the browser-only MOSS mode (no native apps), as its environment says. */
export function browserOnlyEnv(env = process.env) {
  return env.OPENSKY_BROWSER_ONLY === "1";
}

/**
 * What a MOSS host that reads `_meta` is told of the js tool at each approval level: the description with the short
 * ask-first section at "automatic", and with the full one for every other level ("*"). The plain `description` is the
 * full text too, for a reader that ignores `_meta`. Each text is held under 8192 characters. Codex mode keeps the shared
 * description alone.
 */
export function mossDescriptionByLevel(browserOnly = browserOnlyEnv(), access = false, modules = modulesEnv(), extension = true) {
  return {
    [LEVEL_AUTOMATIC]: mossJsDescription(LEVEL_AUTOMATIC, browserOnly, access, modules, extension),
    "*": mossJsDescription(undefined, browserOnly, access, modules, extension),
  };
}

export function mossTools(browserOnly = browserOnlyEnv(), access = false, modules = modulesEnv(), extension = true) {
  return [
    {
      name: "js",
      description: mossJsDescription(undefined, browserOnly, access, modules, extension),
      _meta: { [DESCRIPTION_BY_LEVEL_META]: mossDescriptionByLevel(browserOnly, access, modules, extension) },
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
