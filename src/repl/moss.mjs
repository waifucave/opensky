import { readFileSync } from "node:fs";
import { CONFIRMATION_CATEGORIES } from "../policy.mjs";
import * as TEXT from "./moss-text.mjs";

/**
 * MOSS mode: the same kernel and the same calls, with its own text, two tools,
 * no approval prompts of its own and no browser surfaces. The host app decides
 * who may call a tool; the confirmation categories in policy.mjs stay as they are.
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

export const MOSS_BROWSER_MESSAGE = "Web pages are not available here yet. This runtime drives native apps on this Mac only.";

export const MOSS_SERVER_INSTRUCTIONS = TEXT.SERVER_INSTRUCTIONS;

export const MOSS_JS_DESCRIPTION = TEXT.JS_DESCRIPTION;

export function confirmationLabels() {
  return { ...TEXT.CATEGORY_LABELS };
}

function labelsFor(mode) {
  return CONFIRMATION_CATEGORIES.filter((item) => item.mode === mode).map((item) => TEXT.CATEGORY_LABELS[item.id] ?? item.id);
}

export function confirmationParagraph() {
  return TEXT.confirmationText({
    handoff: labelsFor("handoff"),
    confirm: labelsFor("confirm"),
    preapproval: labelsFor("preapproval"),
    allow: labelsFor("allow"),
  });
}

export function mossGuide() {
  return TEXT.guideText({ confirmation: confirmationParagraph() });
}

export function mossTools() {
  return [
    {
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
    },
    {
      name: "js_reset",
      description: TEXT.JS_RESET_DESCRIPTION,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
  ];
}
