// The typical 10-step task, as the cells a model would send through the `js` tool.
// Elements are found by role and name in the element list, never by fixed numbers, so the
// same steps run on the memory double (phase A) and on real apps (phase B).

/**
 * Per-app settings. `text` matches the line of the element to type into, `scroll` the one to
 * scroll (falls back to `text`), `button` a button that is safe to press.
 */
export const TASK_APPS = {
  memory: { app: "Notes", text: String.raw`^\s*\d+ text\b`, scroll: null, button: String.raw`^\s*\d+ button Save\b`, line: "opensky speed line" },
  calculator: { app: "Calculator", text: null, scroll: null, button: String.raw`^\s*\d+ button .*ID: Seven\b`, line: "12+30=" },
  textedit: { app: "TextEdit", text: String.raw`^\s*\d+ text entry area\b`, scroll: String.raw`^\s*\d+ scroll area\b`, button: String.raw`^\s*\d+ (pop up button|button)\b`, line: "opensky speed line" },
  finder: { app: "Finder", text: null, scroll: String.raw`^\s*\d+ (outline|list|scroll area)\b`, button: String.raw`^\s*\d+ button\b`, line: null },
  safari: { app: "Safari", text: null, scroll: String.raw`^\s*\d+ (HTML content|web area|scroll area)\b`, button: String.raw`^\s*\d+ link\b`, line: null },
};

const PICK = `function pick(text, source) { if (!source) return null; const re = new RegExp(source, "m"); const line = String(text).split("\\n").find((row) => re.test(row)); return line ? Number(line.trim().split(" ")[0]) : null; }`;

/** The ten steps, one cell each. Each entry is [label, code]. */
export function tenStepCells(config) {
  const q = JSON.stringify;
  const typeStep = config.line == null
    ? `nodeRepl.write("no text step for this app")`
    : `await app.typeText(${q(config.line)})`;
  return [
    ["1 open the app and read it", `const app = await cua.getApp(${q(config.app)})\n${PICK}`],
    ["2 read the full list", `const first = await app.getAXState({ disableDiffing: true, emit: false })\nnodeRepl.write(String(first.length))`],
    ["3 click the text area or button", `await app.click(pick(first, ${q(config.text)}) ?? pick(first, ${q(config.button)}) ?? [10, 10])`],
    ["4 type a line", typeStep],
    ["5 press Return", config.line == null ? `nodeRepl.write("no Return step for this app")` : `await app.pressKey("Return")`],
    ["6 scroll down", `await app.scroll(pick(first, ${q(config.scroll)}) ?? pick(first, ${q(config.text)}) ?? [20, 20], "down", 1)`],
    ["7 read again (diff)", `await app.getAXState()`],
    ["8 take a screenshot", `await app.getScreenshot()`],
    ["9 click a button found by name", `const again = await app.getAXState({ disableDiffing: true, emit: false })\nawait app.click(pick(again, ${q(config.button)}) ?? [10, 10])`],
    ["10 read state and picture", `await app.getAXStateAndScreenshot()`],
  ];
}

/** The same ten steps in one cell. */
export function tenStepOneCell(config) {
  return tenStepCells(config).map(([, code]) => code).join("\n");
}
