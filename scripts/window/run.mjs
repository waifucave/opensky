// Foreground mode on one window, with real windows on a runner's own screen: pictures of a small window alone, with its menu open, after it moved, while it
// moves and on a display at two pixels a point; presses that land in it; and every case in which something is in its way. It opens windows and moves the
// pointer, so a GitHub-hosted runner only (or a screen of its own: OPENSKY_OWN_SCREEN=1), never someone's screen.
//   node scripts/window/run.mjs <folder>
import { execFileSync, spawn } from "node:child_process";
import { constants, copyFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { createDispatch } from "../../src/cua.mjs";
import { calls } from "../../src/call-context.mjs";
import { createSky } from "../../src/sky.mjs";
import { createMacosBackend } from "../../src/backends/macos.mjs";
import { Sky } from "../../src/sky.mjs";

if (process.env.OPENSKY_OWN_SCREEN !== "1" && (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted")) {
  console.error("window: it opens windows and clicks: a GitHub-hosted runner only");
  process.exit(2);
}
const mac = process.platform === "darwin", windows = process.platform === "win32";
const out = path.resolve(process.argv[2]), here = import.meta.dirname, file = (name) => path.join(out, name);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const problems = [];
const check = (what, ok, more = "") => { console.log(`window: ${ok ? "ok" : "NOT"} ${what}${more === "" ? "" : ` ${JSON.stringify(more)}`}`); if (!ok) problems.push(what); };
const until = async (test, ms = 5000) => { const end = Date.now() + ms; for (;;) { const got = await test(); if (got || Date.now() > end) return got; await sleep(30); } };

const children = [];
function start(command, args) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] }), rows = [];
  children.push(child);
  child.on("exit", () => { child.gone = true; });
  createInterface({ input: child.stdout }).on("line", (line) => { rows.push(JSON.parse(line)); writeFileSync(file("events.jsonl"), `${path.basename(args.at(-1) ?? command)} ${line}\n`, { flag: "a" }); });
  const said = (key, from = 0) => rows.slice(from).findLast((row) => key in row);
  return {
    child, rows, said,
    /** Sends a command and waits for the frame it leaves. */
    async tell(line) { const from = rows.length; child.stdin.write(`${line}\n`); return until(() => said("frame", from)); },
  };
}
const swift = (name, ...to) => { execFileSync("swiftc", [path.join(here, `${name}.swift`), "-o", file(to[0] ?? name)], { stdio: "inherit" }); for (const other of to.slice(1)) copyFileSync(file(to[0]), file(other)); };
if (mac) { swift("stage", "Stage", "Cover"); swift("display"); execFileSync("swiftc", [path.join(here, "../pill/person.swift"), "-o", file("person")], { stdio: "inherit" }); }
if (windows) {
  const csc = path.join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"), needs = ["/nologo", "/target:exe", "/r:System.Core.dll", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll"];
  for (const name of ["Stage", "Cover"]) execFileSync(csc, [...needs, `/out:${file(`${name}.exe`)}`, path.join(here, "stage.cs")], { stdio: "inherit" });
  execFileSync(csc, [...needs, `/out:${file("person.exe")}`, path.join(here, "../pill/tools.cs")], { stdio: "inherit" });
}
// Each under a name of its own: an app there is told by its program.
if (!mac && !windows) for (const name of ["Stage", "Cover"]) copyFileSync(realpathSync(execFileSync("which", ["python3"], { encoding: "utf8" }).trim()), file(name), constants.COPYFILE_FICLONE);
const [stageCommand, coverCommand, personCommand] = mac ? [[file("Stage")], [file("Cover"), "cover"], [file("person")]]
  : windows ? [[file("Stage.exe")], [file("Cover.exe"), "cover"], [file("person.exe")]]
    : [[file("Stage"), path.join(here, "stage.py")], [file("Cover"), path.join(here, "stage.py"), "cover"], ["python3", path.join(here, "../pill/person.py")]];
const person = (...args) => execFileSync(personCommand[0], [...personCommand.slice(1), ...args.map(String)], { encoding: "utf8" }).trim();

const sky = mac ? new Sky(createMacosBackend({ binary: process.env.OPENSKY_DRIVER }), { captureRoot: file("shots") }) : await createSky({ captureRoot: file("shots") });
const cua = createDispatch(sky, { host: "moss", access: () => ({ need: async () => {}, say: async () => "allow" }) });
const call = (name, args) => calls.run({ meta: { "moss/session": "proof" } }, () => cua.dispatch(name, args));
const screen = async (method, payload = {}) => { const result = await call("screen", { method, payload }); return { ...result, text: (result.emits ?? []).filter((one) => one.type === "text").map((one) => one.text).join("") }; };
const refused = async (work) => { try { await work; return null; } catch (error) { return error.message; } };
const attach = async (app, options = {}) => {
  const made = await screen("attach", { app, ...options });
  const on = (method, payload = {}) => screen(method, { ...payload, attached: made.value.id });
  return { text: made.text, id: made.value.id, title: made.value.title, on, click: (at) => on("click", { target: at }), detach: () => on("detach") };
};
const ext = mac ? "jpeg" : "png";
/** A picture kept under a name, with the colours of some of its points. */
async function picture(win, name) {
  const shot = await win.on("getScreenshot"), to = file(`${name}.${ext}`);
  writeFileSync(to, shot.value.bytes);
  const [, width, height, number] = /picture (\d+)x(\d+)\. Points \[x,y,(\d+)\]/.exec(shot.text).map(Number);
  console.log(`window: ${name}: ${shot.text.trim()}`);
  if (name.startsWith("4") || view !== null) view = number;
  return { text: shot.text, width, height, view: number, at: (x, y) => JSON.parse(person("pixel", to, Math.round(x), Math.round(y), width)) };
}
const near = (rgb, wanted) => rgb.every((value, index) => Math.abs(value - wanted[index]) < 60);
const COLORS = [[255, 0, 0], [0, 255, 0], [0, 0, 255]];
/** The marks are where the window has them, at `scale` pixels a point. (Up and left of their middle, where the pointer's arrow never is after a click.) */
const marked = (shot, stage, left = 0, top = 0, scale = 1) => stage.marks.every(([x, y], index) => [-8, -5].every((by) => near(shot.at((x + left + by) * scale, (y + top + by) * scale), COLORS[index])));
const same = (a, b, by = 2) => a.every((value, index) => Math.abs(value - b[index]) <= by);

let stage, cover, sharp;
/** The last picture's number, for points; none at first, where a bare pair has to do. */
let view = null;
const front = async () => { await stage.tell("front"); };
try {
  stage = start(stageCommand[0], stageCommand.slice(1));
  await until(() => stage.said("frame"), 15000);
  let now = await stage.tell("place 200 150 320 240");
  const { displays } = await sky.backend.screenInfo();
  const display = displays.find((one) => one.main) ?? displays[0], work = display.work ?? display;
  console.log(`window: displays ${JSON.stringify(displays)}`);
  const app = mac ? stageCommand[0] : (await call("listApps", {})).value.find((one) => /stage/i.test(`${one.id} ${one.displayName}`))?.id;
  if (!app) throw new Error("The test window's app is not in the list");

  // The window alone.
  let win = await attach(app);
  console.log(`window: ${win.text}`);
  let shot = await picture(win, "1-window-only");
  now = await stage.tell("report");
  const scale = shot.width / now.frame[2];
  check("the picture has the window's size", Math.abs(shot.height / now.frame[3] - scale) < 0.02 && scale >= 1, [shot.width, shot.height, now.frame]);
  check("its marks are where the window has them", marked(shot, now, 0, 0, scale));
  let from = stage.rows.length;
  const press = async (at) => { const start = stage.rows.length; await win.click(view === null ? at : [...at, view]); return (await until(() => stage.said("press", start), 3000))?.press; };
  let got = await press([now.marks[1][0] * scale, now.marks[1][1] * scale]);
  check("a click on a point of the picture is that point of the window", got && same(got, now.marks[1]), got);

  // It moves.
  now = await stage.tell("place 460 260 320 240");
  got = await press([now.marks[0][0] * scale, now.marks[0][1] * scale]);
  check("the same point after the window moved", got && same(got, now.marks[0]), got);
  shot = await picture(win, "2-after-it-moved");
  check("the picture follows it", marked(shot, now, 0, 0, scale) && shot.width === Math.round(now.frame[2] * scale));
  await stage.tell("run");
  shot = await picture(win, "3-while-it-moves");
  check("and shows it whole while it moves", marked(shot, now, 0, 0, scale));
  got = await press([now.marks[2][0] * scale, now.marks[2][1] * scale]);
  check("a click lands in a moving window near its point", got && same(got, now.marks[2], 24), got);
  await stage.tell("still");

  // Keys.
  from = stage.rows.length;
  await win.on("typeText", { text: "ab" });
  check("typing goes to it", await until(() => stage.rows.slice(from).filter((row) => row.text).map((row) => row.text).join("") === "ab"), stage.rows.slice(from));

  // A menu that reaches out of it.
  now = await stage.tell("place 300 160 320 240");
  await win.click([now.menu[0] * scale, now.menu[1] * scale]);
  await sleep(700);
  shot = await picture(win, "4-with-its-menu");
  check("an open menu that reaches outside is in the picture", shot.height > now.frame[3] * scale + 20 && /what the app opened outside/.test(shot.text), [shot.width, shot.height]);
  const seen = await sky.backend.screenWindow({ app: { id: app, pid: stage.child.pid }, id: win.id });
  const menu = seen.now?.parts[0];
  if (menu) {
    const left = Math.min(menu.x, seen.now.x), up = Math.min(menu.y, seen.now.y);
    check("the window's own marks are still right beside it", marked(shot, now, seen.now.x - left, seen.now.y - up, shot.width / (Math.max(menu.x + menu.width, seen.now.x + seen.now.width) - left)));
    // Its last choice lies outside the window.
    from = stage.rows.length;
    const k = shot.width / (Math.max(menu.x + menu.width, seen.now.x + seen.now.width) - left);
    await win.click([(menu.x - left + menu.width / 2) * k, (menu.y - up + menu.height - 16) * k, shot.view]);
    check("a click on it there chooses", (await until(() => stage.said("choice", from), 3000))?.choice === "Choice 8", stage.said("choice", from));
  } else check("the menu is one of the window's parts", false, seen);
  shot = await picture(win, "5-menu-closed");
  check("closed again, the picture is the window's alone", shot.width === Math.round(now.frame[2] * scale) && shot.height === Math.round(now.frame[3] * scale), [shot.width, shot.height]);

  // A dialog of its own, half outside.
  await stage.tell("dialog");
  await sleep(500);
  shot = await picture(win, "6-with-a-dialog");
  check("a dialog that reaches outside is in the picture", shot.width > now.frame[2] * scale + 20, [shot.width, shot.height]);
  await stage.tell("nodialog");
  await sleep(300);

  // A second window of the same app over it.
  await stage.tell("second");
  await sleep(500);
  shot = await picture(win, "7-under-a-second-window");
  check("another window of the app is said and not shown", /Over it, not shown here: /.test(shot.text) && marked(shot, now, 0, 0, scale));
  from = stage.rows.length;
  let words = await refused(win.click([100 * scale, 100 * scale, shot.view]));
  check("a click under it is refused, with nothing done", /Another window of .* covers that place\. Nothing was done/.test(words) && !stage.said("press", from), words);
  words = await refused(win.on("typeText", { text: "no" }));
  check("and so is typing", /Nothing was done/.test(words) && !stage.said("text", from), words);
  win = await attach(app, { window: "Stage" });
  check("its title names the window, and attaching brings it over the other", win.title === "Stage" && /"Second"/.test(win.text), win.text);
  got = await press([now.marks[0][0] * scale, now.marks[0][1] * scale]);
  check("a click works there again", got && same(got, now.marks[0]), got);
  await stage.tell("nosecond");

  // What stays on top.
  cover = start(coverCommand[0], coverCommand.slice(1));
  await until(() => cover.said("frame"), 15000);
  const small = await cover.tell("place 480 250 200 160");
  await sleep(300);
  const before = (await stage.tell("front")).frame;
  await until(async () => (await sky.backend.screenInfo()).front?.pid === stage.child.pid, 3000);
  shot = await picture(win, "8-moved-from-under");
  now = await stage.tell("report");
  const apart = (a, b) => a[0] >= b[0] + b[2] || b[0] >= a[0] + a[2] || a[1] >= b[1] + b[3] || b[1] >= a[1] + a[3];
  check("the window is moved from under what stays on top, on its display", apart(now.frame, small.frame) && now.frame[0] >= work.x && now.frame[1] >= work.y && now.frame[0] + now.frame[2] <= work.x + work.width
    && now.frame[1] + now.frame[3] <= work.y + work.height, [before, small.frame, now.frame]);
  check("at the size it had, and that is said", same(now.frame.slice(2), before.slice(2)) && /moved out from under/.test(shot.text), shot.text);
  got = await press([300 * scale, 130 * scale]);
  check("a click where it had been covered lands in it", got && same(got, [300, 130]), got);
  await cover.tell(`place ${now.frame[0] + 200} ${now.frame[1] + 60} 200 160`);
  got = await press([300 * scale, 130 * scale]);
  check("a cover that comes after the picture: it moves for the click", got && same(got, [300, 130]) && !cover.said("press"), got);
  await win.detach();
  now = await stage.tell("report");
  check("detached, it is back where it was", same(now.frame, before), [before, now.frame]);

  // A turn ends: the window goes back, and a picture of that turn still means its places.
  await cover.tell("place 480 250 200 160");
  win = await attach(app);
  shot = await picture(win, "8b-before-the-turn-ends");
  sky.endScreen("proof");
  await sky.windowsBack();
  check("the end of a turn puts it back", same((await stage.tell("report")).frame, before));
  const [first, own] = [stage.rows.length, cover.rows.length];
  await win.click([300 * scale, 130 * scale, shot.view]);
  got = (await until(() => stage.said("press", first), 3000))?.press;
  check("a point of that turn's picture is the window's in the next, moved clear again", got && same(got, [300, 130]) && !cover.said("press", own), got);
  await win.detach();

  // The person moves it meanwhile.
  await cover.tell("place 480 250 200 160");
  win = await attach(app);
  await stage.tell(`place ${work.x + 20} ${work.y + 40} 320 240`);
  const theirs = (await stage.tell("report")).frame;
  await win.detach();
  check("one the person moved meanwhile stays there", same((await stage.tell("report")).frame, theirs));

  // One that can't fit.
  const big = [work.x + 10, work.y + 10, work.width - 20, work.height - 20];
  await stage.tell(`place ${big.join(" ")}`);
  await sleep(300);
  const large = (await stage.tell("report")).frame;
  await cover.tell(`place ${work.x + work.width - 330} ${work.y + work.height - 260} 300 240`);
  const corner = cover.said("frame").frame;
  win = await attach(app);
  now = await stage.tell("report");
  check("one that can't fit is made smaller", apart(now.frame, corner) && (now.frame[2] < large[2] - 50 || now.frame[3] < large[3] - 50), [large, corner, now.frame]);
  await picture(win, "9-made-smaller");
  await win.detach();
  check("and gets its size back", same((await stage.tell("report")).frame, large), (await stage.tell("report")).frame);

  // One that keeps its size.
  await stage.tell(`least ${work.width - 60} ${work.height - 100}`);
  win = await attach(app);
  shot = await picture(win, "10-it-keeps-its-size");
  now = await stage.tell("report");
  check("one that keeps its size stays, and what covers which part is said", same(now.frame, large, 4) && /Over it, not shown here: \S.* at \[\d+,\d+,\d+,\d+\]/.test(shot.text), [now.frame, shot.text]);
  const k = shot.width / now.frame[2], under = [(corner[0] - now.frame[0] + 100) * k, (corner[1] - now.frame[1] + 100) * k];
  from = [stage.rows.length, cover.rows.length];
  words = await refused(win.click([...under, view]));
  check("a click under it is refused, and neither gets it", /covers that place\. Nothing was done/.test(words) && !stage.said("press", from[0]) && !cover.said("press", from[1]), words);
  got = await press([now.marks[0][0] * k, now.marks[0][1] * k]);
  check("beside it a click works", got && same(got, now.marks[0]), got);
  await win.detach();
  await stage.tell("least 10 10");

  // Full screen.
  await stage.tell("full");
  if (await until(async () => (await stage.tell("report")).full, 6000)) {
    await sleep(1500);
    const full = (await stage.tell("report")).frame;
    win = await attach(app);
    shot = await picture(win, "11-full-screen");
    check("in full screen it stays, and what covers it is said", same((await stage.tell("report")).frame, full) && (/Over it, not shown here/.test(shot.text) || !(mac || windows)), shot.text); // (openbox puts it over what stays on top.)
    await win.detach();
    await stage.tell("full");
    await until(async () => !(await stage.tell("report")).full, 6000);
    await sleep(1500);
  } else console.log("window: this runner never gave the window full screen");
  await stage.tell("place 300 160 320 240");

  // Another app's ordinary window over it.
  await cover.tell("level 0");
  win = await attach(app);
  now = await stage.tell("report");
  await cover.tell(`place ${now.frame[0] + 100} ${now.frame[1] + 60} 260 200`);
  await cover.tell("front");
  await until(async () => (await sky.backend.screenWindow({ app: { id: app, pid: stage.child.pid }, id: win.id })).now?.above.length > 0, 4000);
  shot = await picture(win, "12-under-another-app");
  check("another app's window is said and not shown", /Over it, not shown here: /.test(shot.text) && marked(shot, now, 0, 0, scale) && !near(shot.at(200 * scale, 120 * scale), [255, 0, 255]), shot.text);
  from = [stage.rows.length, cover.rows.length];
  words = await refused(win.click([200 * scale, 120 * scale, view]));
  check("a click under it is refused, and neither gets it", /covers that place\. Nothing was done/.test(words) && !stage.said("press", from[0]) && !cover.said("press", from[1]), words);
  await screen("attach", { app });
  got = await press([200 * scale, 120 * scale]);
  check("attached again, it is in front and takes the click", got && same(got, [200, 120]), got);
  cover.child.stdin.write("quit\n");
  await until(() => cover.child.gone);

  // At two pixels a point.
  if (mac) {
    sharp = start(file("display"), []);
    const there = await until(() => sharp.said("id")?.scale === 2 && sharp.said("id"), 10000) || sharp.said("id");
    await sleep(2000);
    console.log(`window: the display's own words ${JSON.stringify(sharp.rows)}`);
    const at = (await sky.backend.screenInfo()).displays.find((one) => one.id === there?.id);
    if (at?.scale !== 2) {
      const fresh = createMacosBackend({ binary: process.env.OPENSKY_DRIVER });
      console.log(`window: a helper started now says ${JSON.stringify((await fresh.screenInfo()).displays)}`);
      await fresh.close();
    }
    if (at) {
      console.log(`window: the second display ${JSON.stringify(at)}`);
      await stage.tell(`place ${at.x + 200} ${at.y + 160} 320 240`);
      await sleep(800);
      now = await stage.tell("report");
      win = await attach(app);
      shot = await picture(win, "13-at-scale-2");
      check("on a display with scale 2 the picture has two pixels a point", at.scale === 2 && shot.width === now.frame[2] * 2 && shot.height === now.frame[3] * 2, [at.scale, shot.width, shot.height]);
      check("its marks are right there", marked(shot, now, 0, 0, 2));
      got = await press([now.marks[1][0] * 2, now.marks[1][1] * 2]);
      check("a click there is the window's point", got && same(got, now.marks[1]), got);
      await win.click([now.menu[0] * 2, now.menu[1] * 2, view]);
      await sleep(700);
      shot = await picture(win, "14-menu-at-scale-2");
      check("with its menu open too", shot.height > now.frame[3] * 2 + 40, [shot.width, shot.height]);
      await win.on("pressKey", { key: "Escape" });
      await sleep(300);
      await win.detach();
    } else check("a second display at two pixels a point", false, there);
    await stage.tell("place 300 160 320 240");
    sharp.child.kill();
    await sleep(1500);
    await front();
  }

  // The person comes first: while they use the mouse, the window is neither brought forward nor clicked in.
  // (What follows the agent's own press within a moment counts as that.)
  await sleep(1200);
  let last = 0;
  const hands = (async () => {
    for (const x of [40, 60, 80, 100]) {
      await new Promise((done) => spawn(personCommand[0], [...personCommand.slice(1), "move", String(x), "600"], { stdio: "ignore" }).on("exit", done));
      last = Date.now();
      await sleep(80);
    }
  })();
  await until(() => last > 0);
  words = await refused(attach(app).then((made) => { win = made; }));
  check("attaching waits for the person at the mouse", words === null ? Date.now() - last > 600 : /The person is using the mouse or keyboard/.test(words), words ?? Date.now() - last);
  await hands;
  await sleep(1000);

  // Not there any more. The whole display goes on.
  win = await attach(app);
  await picture(win, "15-before-it-is-minimised");
  await stage.tell("minimize");
  await sleep(1500);
  for (const [name, work] of [["a picture", () => win.on("getScreenshot")], ["a click", () => win.click([5, 5, view])]]) {
    words = await refused(work());
    check(`minimised: ${name} is answered plainly`, /is minimised\. Nothing was done/.test(words), words);
  }
  const whole = await screen("getScreenshot");
  writeFileSync(file(`16-whole-display.${ext}`), whole.value.bytes);
  check("the whole display goes on as before", /Whole display 0/.test(whole.text), whole.text);
  win = await attach(app);
  shot = await picture(win, "17-back-from-minimised");
  check("attaching again brings it back", shot.width > 100);
  stage.child.stdin.write("quit\n");
  await until(() => stage.child.gone);
  await sleep(300);
  words = await refused(win.on("getScreenshot"));
  check("its app gone: a plain answer", /has quit\. Nothing was done/.test(words), words);
  check("and the whole display still goes on", /Whole display 0/.test((await screen("getScreenshot")).text));
} catch (error) {
  problems.push(error.stack ?? String(error));
  console.error(error);
  if (mac) { execFileSync("screencapture", ["-x", "-t", "png", file("at-the-end.png")]); console.log(person("all").split("\n").filter((line) => /shown (1|true)/.test(line)).slice(0, 40).join("\n")); }
} finally {
  await sky.windowsBack();
  await sky.backend.close();
  for (const child of children) child.kill();
}
console.log(problems.length === 0 ? "window: all right" : `window: ${problems.length} problem(s)`);
process.exit(problems.length === 0 ? 0 : 1);
