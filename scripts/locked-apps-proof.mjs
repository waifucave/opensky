// The last step of an isolated GitHub job. No desktop pictures, no unlock.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createAccess } from "../src/access.mjs";
import { createMacosBackend } from "../src/backends/macos.mjs";
import { createDispatch } from "../src/cua.mjs";
import { Sky } from "../src/sky.mjs";

const env = process.env;
assert.ok(process.platform === "darwin" && env.GITHUB_ACTIONS === "true" && env.RUNNER_OS === "macOS"
  && env.OPENSKY_RUNNER === "github-hosted" && env.GITHUB_REPOSITORY?.toLowerCase() === "waifucave/opensky");
const fixture = (action) => execFileSync(path.join(env.RUNNER_TEMP, "locked-fixture"), [action], { encoding: "utf8", timeout: 20000 }).trim();
const document = path.join(env.RUNNER_TEMP, "OpenSky-proof.txt");
const text = "com.apple.TextEdit";
const calc = "com.apple.calculator";
const commands = [];
const backend = createMacosBackend({ onReply: ({ cmd }) => commands.push(cmd) });
const sky = new Sky(backend, { captureRoot: path.join(env.RUNNER_TEMP, "app-pictures") });
let answer = "allow";
let question;
const access = createAccess({ ask: (q) => { question = q; return answer; } });
let claims = 0;
const { dispatch } = createDispatch(sky, {
  host: "moss", access: () => access, signs: () => true,
  claimScreen() { claims++; throw new Error("A locked app must not claim the screen."); },
});
const app = (method, payload = {}) => dispatch("app", { appId: text, method, payload });
const marked = (action) => {
  assert.equal(question.version, 1);
  assert.equal(question.action, action);
  assert.equal(question.locked, true);
};
const newItem = (state) => {
  const match = /^(\d+) menu item "File > New"$/m.exec(state);
  assert.ok(match, "TextEdit has an enabled File > New");
  return Number(match[1]);
};
async function pressNew(state) {
  const before = Number(fixture("windows"));
  await app("click", { element_index: newItem(state) });
  marked("click");
  const end = Date.now() + 5000;
  let after;
  do {
    await pause(150);
    after = Number(fixture("windows"));
  } while (after <= before && Date.now() < end);
  assert.ok(after > before, "File > New opened a TextEdit window");
  console.log("File > New, TextEdit windows", before, "to", after);
}

try {
  await writeFile(document, Array.from({ length: 200 }, (_, i) => "OpenSky sample line " + i).join("\n"));
  execFileSync("/usr/bin/open", ["-g", "-b", text, document]);
  assert.ok(Number(fixture("windows")) > 0);
  const open = await backend.lockState();
  assert.equal(open.locked, false);
  await dispatch("getApp", { target: text });
  assert.equal("locked" in question, false);
  assert.equal((await backend.identifyApp(calc)).isRunning, false);

  fixture("lock");
  const behind = await backend.lockState();
  assert.equal(behind.locked, true);
  assert.notEqual(open.stamp, behind.stamp);
  console.log("Locked with the display on");
  commands.length = 0;
  answer = "refuse";
  await assert.rejects(app("getAXStateAndScreenshot"), /this isn't allowed while it is\. Nothing was done/);
  marked("get_app_state");
  assert.ok(!commands.includes("locked_app_state"));
  answer = "allow";
  const picture = await app("getAXStateAndScreenshot");
  marked("get_app_state");
  const { state, screenshot } = picture.value;
  assert.match(state, /Mac is locked.*window picture.*menus/);
  assert.doesNotMatch(state, /OpenSky sample line/);
  assert.deepEqual([...screenshot.bytes.slice(0, 2)], [255, 216]);
  assert.ok(screenshot.bytes.length > 1000);
  console.log("TextEdit window JPEG bytes", screenshot.bytes.length, "menu items", state.match(/^\d+ menu item/gm)?.length);
  for (const [action, payload] of [["click", { x: 10, y: 10 }], ["typeText", { text: "example" }], ["scroll", { x: 4, y: 8, direction: "down", pages: 1 }]]) {
    await assert.rejects(app(action, payload), /Mac is locked/);
    assert.equal("locked" in question, false);
  }
  assert.ok(!commands.some((cmd) => ["click", "type_text", "scroll", "screen_input", "screen_picture", "tree"].includes(cmd)));
  console.log("Host refusal, window click, typing and scrolling refused");
  await pressNew(state);
  const opened = await dispatch("computer", { method: "get_app_state", payload: { app: calc } });
  marked("get_app_state");
  assert.equal(question.id, calc);
  assert.equal((await backend.identifyApp(calc)).isRunning, true);
  const [notice, title, firstMenu] = opened.value.text.split("\n");
  assert.match(notice, /Mac is locked.*window picture.*menus/);
  assert.equal(title, 'Window: "Calculator", App: Calculator.');
  assert.match(firstMenu, /^\d+ menu item "Calculator > About Calculator"$/);
  const bytes = (await stat(new URL(opened.value.screenshot.url))).size;
  assert.ok(bytes > 1000);
  console.log("Opened Calculator while locked, JPEG bytes", bytes);

  execFileSync("/usr/bin/pmset", ["displaysleepnow"]);
  fixture("asleep");
  const start = Date.now();
  await assert.rejects(app("getScreenshot"), /display is asleep/);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 8000, "sleeping picture has its own deadline");
  console.log("Sleeping display, picture unavailable in", elapsed, "ms");
  const menus = await app("getAXState");
  marked("get_app_state");
  await pressNew(menus.value);
  fixture("asleep");
  assert.equal((await backend.lockState()).locked, true);
  assert.equal(claims, 0);
  assert.ok(!commands.includes("pill"));
  console.log("Locked app operations claimed no screen and sent no sign");
  console.log("Menus still work with the display asleep and the Mac locked");
} finally {
  await backend.close();
}
