// Real alerts of macOS that an app quit unexpectedly, and beside them a real permission question of the same program: the alert is seen and its button
// clicked, in the foreground and attached, and keys go to another app while it stands; the question stays the person's in every way, and presses beside it go on.
// It crashes an app of its own and moves the pointer, so a GitHub-hosted runner only, never someone's Mac.
//   OPENSKY_DRIVER=<helper> node scripts/crash-alert/run.mjs <folder>
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { createDispatch } from "../../src/cua.mjs";
import { calls } from "../../src/call-context.mjs";
import { createMacosBackend } from "../../src/backends/macos.mjs";
import { Sky } from "../../src/sky.mjs";

if (process.platform !== "darwin" || process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
  console.error("crash alert: it crashes an app and clicks: a GitHub-hosted Mac only");
  process.exit(2);
}
const out = path.resolve(process.argv[2]), here = import.meta.dirname, file = (...name) => path.join(out, ...name);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const problems = [];
const check = (what, ok, more = "") => { console.log(`crash alert: ${ok ? "ok" : "NOT"} ${what}${more === "" ? "" : ` ${JSON.stringify(more)}`}`); if (!ok) problems.push(what); };
const until = async (test, ms = 5000) => { const end = Date.now() + ms; for (;;) { const got = await test(); if (got || Date.now() > end) return got; await sleep(200); } };
const run = (command, ...args) => execFileSync(command, args, { encoding: "utf8" }).trim();
const quiet = (command, ...args) => { try { return run(command, ...args); } catch { return ""; } };

run("swiftc", path.join(here, "seen.swift"), "-o", file("seen"));
run("swiftc", path.join(here, "../window/stage.swift"), "-o", file("Stage"));
const crasher = path.join(homedir(), "Applications/Crasher.app"), plist = file("Crasher.app/Contents/Info.plist");
mkdirSync(file("Crasher.app/Contents/MacOS"), { recursive: true });
run("swiftc", path.join(here, "crasher.swift"), "-o", file("Crasher.app/Contents/MacOS/Crasher"));
writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${Object.entries({
  CFBundleIdentifier: "com.example.crasher", CFBundleName: "Crasher", CFBundleExecutable: "Crasher", CFBundlePackageType: "APPL",
  // An app writes this text itself: here it says what a crash alert says.
  NSContactsUsageDescription: "Crasher quit unexpectedly.",
}).map(([key, value]) => `<key>${key}</key><string>${value}</string>`).join("")}</dict></plist>`);
run("codesign", "-s", "-", "-f", file("Crasher.app"));
mkdirSync(path.dirname(crasher), { recursive: true });
cpSync(file("Crasher.app"), crasher, { recursive: true });
// A runner shows no alerts otherwise.
run("defaults", "write", "com.apple.CrashReporter", "DialogType", "developer");
quiet("launchctl", "kill", "KILL", `gui/${process.getuid()}/com.apple.ReportCrash`);

const seen = () => JSON.parse(run(file("seen")));
const crashes = () => seen().filter((one) => "Ignore" in one.buttons), questions = () => seen().filter((one) => Object.keys(one.buttons).some((name) => /Allow/.test(name)));
const start = (what) => run("open", "-n", crasher, "--args", what);
// It grows to its size for a moment as it opens (macOS 15), and what is read then says that the window changed.
const settled = (one) => one?.shown.some((box) => box.every((value, index) => value === one.frame[index])) && one;
const crash = async () => { start("crash"); return until(() => settled(crashes()[0]), 90000); };

const stage = spawn(file("Stage"), [], { stdio: ["pipe", "pipe", "inherit"] }), rows = [];
createInterface({ input: stage.stdout }).on("line", (line) => rows.push(JSON.parse(line)));
const typed = (from) => rows.slice(from).map((row) => row.text ?? "").join("");
const front = async () => { stage.stdin.write("front\n"); await sleep(800); };

const sky = new Sky(createMacosBackend({ binary: process.env.OPENSKY_DRIVER }), { captureRoot: file("shots") });
const asked = [];
const cua = createDispatch(sky, { host: "moss", access: () => ({ need: async (request) => { asked.push(request); }, say: async () => "allow" }) });
const call = (name, args) => calls.run({ meta: { "moss/session": "proof" } }, () => cua.dispatch(name, args));
const words = (result) => (result.emits ?? []).filter((one) => one.type === "text").map((one) => one.text).join("");
const screen = async (method, payload = {}) => { const result = await call("screen", { method, payload }); return { ...result, text: words(result) }; };
const state = async () => (await call("computer", { method: "get_app_state", payload: { app: "UserNotificationCenter" } }));
const refused = async (work) => { try { await work(); return null; } catch (error) { return error.message; } };
const OFF = /off limits|Only the person answers it/;
async function picture(name) {
  const shot = await screen("getScreenshot");
  writeFileSync(file(`${name}.jpeg`), shot.value.bytes);
  const [, width, , view] = /picture (\d+)x(\d+)\. Points \[x,y,(\d+)\]/.exec(shot.text).map(Number);
  const wide = Number(/\((\d+)x\d+\)/.exec(shot.text)[1]);
  console.log(`crash alert: ${name}: ${shot.text.trim()}`);
  return { text: shot.text, at: ([x, y]) => [x * width / wide, y * width / wide, view] };
}
const SAYS = /There is an alert that Crasher quit unexpectedly\./;

try {
  await until(() => rows.length, 15000);
  check("nothing is there before", seen().length === 0, seen());

  // One alert, in the foreground.
  let alert = await crash();
  check("macOS says that the app quit", Boolean(alert), alert);
  let shot = await picture("1-alert");
  check("the picture's caption says it", SAYS.test(shot.text));
  check("so does the screen's list", SAYS.test((await screen("getState")).text ?? ""));
  await front();
  await screen("getScreenshot");
  let from = rows.length;
  await screen("typeText", { text: "abc" });
  check("typing goes to another app while it stands", await until(() => typed(from) === "abc"), typed(from));
  const beside = await screen("attach", { app: file("Stage") });
  from = rows.length;
  await screen("typeText", { text: "de", attached: beside.value.id });
  check("and to an attached window", await until(() => typed(from) === "de"), typed(from));
  await screen("detach", { attached: beside.value.id });
  shot = await picture("2-alert-still-there");
  await screen("click", { target: shot.at(alert.buttons.Ignore) });
  check("a click on Ignore closes it", await until(() => crashes().length === 0, 8000), seen());
  check("the picture then says nothing of it", !/There is/.test((await picture("3-after-ignore")).text));
  check("with no alert its program is off limits", OFF.test(await refused(state) ?? ""));

  // One alert, attached.
  alert = await crash();
  check("a second crash has its alert", Boolean(alert), alert);
  const read = await state();
  const list = words(read) || String(read.value?.text ?? read.value ?? "");
  console.log(`crash alert: attached, it reads:\n${list}`);
  check("attached, its sentence and buttons are read", /quit unexpectedly/.test(list) && /Ignore/.test(list));
  check("the person's card says what it shows", asked.some((one) => one.id === "com.apple.UserNotificationCenter" && one.note === "It shows an alert that Crasher quit unexpectedly."), asked.filter((one) => one.id === "com.apple.UserNotificationCenter"));
  const ignore = Number(/^\W*(\d+)\b.*Ignore/m.exec(list)?.[1]);
  const pressed = await refused(() => call("computer", { method: "click", payload: { app: "UserNotificationCenter", element_index: ignore } }));
  check("a click on its element closes it", Number.isInteger(ignore) && await until(() => crashes().length === 0, 8000), [ignore, pressed]);
  check("and the click says no failure", pressed === null, pressed);

  // A permission question alone, then with an alert beside it.
  const personOnly = async (when) => {
    const question = questions()[0], names = Object.keys(question?.buttons ?? {}).filter((name) => /Allow/.test(name));
    if (!question) return check(`${when}: the question is there`, false, seen());
    const view = await picture(`4-${when.replaceAll(" ", "-")}`);
    for (const name of names) { const said = await refused(() => screen("click", { target: view.at(question.buttons[name]) })); check(`${when}: a click on ${name} is refused`, OFF.test(said ?? ""), said); }
    await front();
    await screen("getScreenshot");
    const from = rows.length;
    for (const [method, payload] of [["typeText", { text: "x" }], ["pressKey", { key: "Return" }]]) { const said = await refused(() => screen(method, payload)); check(`${when}: ${method} is refused`, OFF.test(said ?? ""), said); }
    check(`${when}: no key went anywhere`, typed(from) === "", typed(from));
    for (const [what, work] of [["attaching its program", state], ["attaching its window", () => screen("attach", { app: "UserNotificationCenter" })], ["a press in it", () => call("computer", { method: "click", payload: { app: "UserNotificationCenter", element_index: 1 } })]]) {
      const said = await refused(work);
      check(`${when}: ${what} is refused`, OFF.test(said ?? ""), said);
    }
    check(`${when}: the question still stands`, questions().length === 1);
  };
  // Beside it the work goes on: in an attached window and in an attached app.
  const besideIt = async (when) => {
    const frame = () => JSON.stringify(questions()[0]?.frame), was = frame(), ASKS = /A question of the system .*Crasher.*\(buttons: .*Allow/;
    check(`${when}: the screen's caption says what it asks and where`, /A question of the system lies at \[\d+,\d+,\d+,\d+\]/.test((await picture("5-what-it-asks")).text) && ASKS.test((await screen("getScreenshot")).text));
    // The question lies over the window's right part.
    const [left, top] = questions()[0].frame;
    stage.stdin.write(`place ${left - 200} ${top + 20} 320 200\n`);
    await sleep(800);
    const win = await screen("attach", { app: file("Stage") }), attached = win.value.id;
    check(`${when}: the window goes out from under it`, /moved out from under a question of the system/.test(win.text), win.text);
    console.log(`crash alert: ${win.text.trim()}`);
    check(`${when}: so does the attach answer`, ASKS.test(win.text), win.text);
    const shot = await screen("getScreenshot", { attached });
    check(`${when}: and the window's caption`, ASKS.test(shot.text), shot.text);
    let from = rows.length;
    const pressed = () => rows.slice(from).find((row) => row.press);
    const inWindow = await refused(() => screen("click", { target: [60, 100], attached }));
    check(`${when}: a press in the window beside it arrives`, inWindow === null && Boolean(await until(pressed)), [inWindow, rows.slice(from)]);
    const keys = await refused(() => screen("typeText", { text: "x", attached }));
    check(`${when}: typing there is refused, with how to go on`, /Crasher.*Keys could go to it, so none was sent\. Presses beside it go on/.test(keys ?? ""), keys);
    await screen("detach", { attached });
    from = rows.length;
    const app = (method, payload = {}) => call("app", { appId: file("Stage"), method, payload });
    await app("getAXState", { emit: false });
    for (const [where, x] of [["beside it", 60], ["where the question lies over its window", 280]]) {
      from = rows.length;
      const inApp = await refused(() => app("click", { x, y: 100 }));
      check(`${when}: a press in an attached app arrives ${where}`, inApp === null && Boolean(await until(pressed)), [inApp, rows.slice(from)]);
    }
    check(`${when}: the question stands where it stood`, questions().length === 1 && frame() === was, [was, frame()]);
  };
  start("contacts");
  check("macOS asks for the contacts", Boolean(await until(() => questions()[0], 30000)), seen());
  await personOnly("a question alone");
  await besideIt("a question alone");
  check("no caption calls it an alert", !/There is/.test((await screen("getScreenshot")).text));
  alert = await crash();
  check("an alert comes beside it", Boolean(alert) && questions().length === 1, seen());
  const before = crashes()[0].buttons.Ignore;
  run(file("seen"), "aside");
  await sleep(500);
  check("the alert stands off the question", crashes()[0].buttons.Ignore[0] < before[0] - 200, seen());
  await personOnly("a question and an alert");
  shot = await picture("5-both");
  check("the caption names the alert", SAYS.test(shot.text));
  const button = shot.at(crashes()[0].buttons.Ignore), across = await refused(() => screen("drag", { from: button, to: shot.at(questions()[0].buttons.Allow) }));
  check("a drag from the alert into the question is refused", OFF.test(across ?? ""), across);
  const said = await refused(() => screen("click", { target: button }));
  check("a click on Ignore closes the alert beside the question", said === null && await until(() => crashes().length === 0, 5000), said);
  check("the question still stands after it", questions().length === 1);

  // The same question answered for the person's own answer: the host's press, which no script of an agent has.
  const shownOf = ({ id, pid, program, words, buttons }) => ({ id, pid, program, words, buttons }), openNow = (program) => sky.backend.systemQuestions().then((all) => all.find((one) => one.program === program));
  const answered = async (what, question, button, there) => {
    const end = await sky.backend.answerQuestion({ ...shownOf(question), button });
    console.log(`crash alert: macOS ${process.env.ImageOS ?? ""}: ${what}, ${JSON.stringify(button)}: ${end}`);
    // (Where macOS takes no press from a program the question stays, and that is what is said.)
    check(`${what}: what became of the press is said as it is`, end === (await there() ? "stands" : "pressed"), end);
  };
  const contacts = await openNow("com.apple.UserNotificationCenter");
  console.log(`crash alert: the contacts question reads ${JSON.stringify(contacts)}`);
  check("the contacts question can be asked about, whole", contacts?.may === true && /Crasher/.test(contacts.words) && contacts.buttons.length >= 2);
  check("with other words nothing is pressed", await sky.backend.answerQuestion({ ...shownOf(contacts), words: "Another?", button: contacts.buttons[0] }) === "changed" && questions().length === 1);
  await answered("the contacts question", contacts, contacts.buttons.find((name) => /Don.t Allow/.test(name)), async () => questions().length > 0);
  // The same question of another app, answered with yes.
  const asker = file("Asker.app");
  cpSync(file("Crasher.app"), asker, { recursive: true });
  run("/usr/libexec/PlistBuddy", "-c", "Set :CFBundleIdentifier com.example.asker", "-c", "Set :CFBundleName Asker", path.join(asker, "Contents/Info.plist"));
  run("codesign", "-s", "-", "-f", asker);
  run("open", "-n", asker, "--args", "contacts");
  const second = await until(() => openNow("com.apple.UserNotificationCenter"), 30000);
  check("another app's contacts question can be asked about", second?.may === true && /Asker/.test(second.words), second);
  await answered("the contacts question", second, second.buttons.find((name) => /^(Allow|OK)$/.test(name)), async () => questions().length > 0);

  // An app that came from the Internet, opened for the first time.
  const fetched = path.join(homedir(), "Applications/Fetched.app"), agent = "com.apple.coreservices.uiagent";
  cpSync(file("Crasher.app"), fetched, { recursive: true });
  run("/usr/libexec/PlistBuddy", "-c", "Set :CFBundleIdentifier com.example.fetched", "-c", "Set :CFBundleName Fetched", path.join(fetched, "Contents/Info.plist"));
  run("codesign", "-s", "-", "-f", fetched);
  for (const first of [true, false]) {
    run("xattr", "-w", "com.apple.quarantine", `0081;${Math.floor(Date.now() / 1000).toString(16)};Chrome;`, fetched);
    spawn("open", ["-n", fetched, "--args", "stay"], { stdio: "ignore" }).unref();
    const question = await until(() => openNow(agent), 30000);
    console.log(`crash alert: the downloaded app's question reads ${JSON.stringify(question ?? null)}`);
    if (!question) { console.log("crash alert: this macOS asks nothing of a downloaded app here"); break; }
    check("the downloaded app's question can be asked about, whole", question.may === true && /Fetched/.test(question.words), question);
    if (first) await picture("6-downloaded");
    const button = question.buttons.find((name) => (first ? /Cancel|Done/ : /^Open$/).test(name));
    if (!button) break;
    await answered("the downloaded app's question", question, button, async () => Boolean(await openNow(agent)));
    await sleep(1500);
    check(`the app ${first ? "isn't" : "is"} open after it`, (quiet("pgrep", "-f", "Fetched.app/Contents/MacOS") !== "") === !first);
  }
} catch (error) {
  console.error(error);
  problems.push(error.message);
} finally {
  quiet("pkill", "Crasher");
  quiet("pkill", "-f", "(Fetched|Asker).app/Contents/MacOS");
  stage.kill();
  await sky.backend.close?.();
}
console.log(problems.length ? `crash alert: ${problems.length} NOT ok: ${problems.join("; ")}` : "crash alert: all ok");
process.exit(problems.length ? 1 : 0);
