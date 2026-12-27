// Real clicks, captures and windows. This runs on GitHub's Mac alone.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { createRun, now } from "../../bench/lib.mjs";
import { createMacosBackend } from "../../src/backends/macos.mjs";
import { Sky } from "../../src/sky.mjs";
import { calls } from "../../src/call-context.mjs";
import { createDispatch } from "../../src/cua.mjs";
import { gallery } from "./states.mjs";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") throw new Error("A GitHub-hosted runner only");
const out = path.resolve(process.argv[2]);
const file = (name) => path.join(out, name);
mkdirSync(out, { recursive: true });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const problems = [];
function check(label, ok, detail = "") {
  console.log(ok ? "ok" : "NOT", label, detail);
  if (!ok) problems.push(label);
}
async function until(test) {
  const end = Date.now() + 5000;
  while (!test() && Date.now() < end) await pause(20);
  return Boolean(test());
}
const binary = process.env.OPENSKY_DRIVER;
execFileSync(binary, [], { env: { ...process.env, OPENSKY_POINTER_PICTURES: out }, input: gallery() });
execFileSync("swiftc", ["scripts/pointer/stage.swift", "-o", file("Maple")], { stdio: "inherit" });
copyFileSync(file("Maple"), file("Fig"));
execFileSync("swiftc", ["scripts/pill/person.swift", "-o", file("person")], { stdio: "inherit" });
execFileSync("swiftc", ["scripts/pointer/press.swift", "-o", file("press")], { stdio: "inherit" });
execFileSync("swiftc", ["scripts/pointer/type.swift", "-o", file("type")], { stdio: "inherit" });
const children = [];
async function stage(name) {
  const program = file(name);
  const child = spawn(program, [], { stdio: ["pipe", "pipe", "inherit"] });
  children.push(child);
  const events = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    events.push(JSON.parse(line));
    writeFileSync(file(name + ".jsonl"), line + "\n", { flag: "a" });
  });
  const last = () => events.findLast((event) => event.number);
  if (!await until(() => last()?.key)) throw new Error(name + " did not open");
  return { program, pid: child.pid, events, last, send: (cmd) => child.stdin.write(cmd + "\n") };
}
const backend = createMacosBackend({ binary });
const times = createRun("pointer");
const person = (...args) => execFileSync(file("person"), args.map(String), { encoding: "utf8" }).trim();
const photo = (name) => {
  const to = file(name + ".png");
  execFileSync("screencapture", ["-x", "-t", "png", to]);
  return to;
};
const orange = ([r,g,b]) => r > 165 && r >= g && g > b + 32 && r > b + 100 && b < 110;
const green = ([r,g,b]) => g > 105 && g > r + 55 && g > b + 20 && b < 160;
const session = (sky, appId, color, dispatch = createDispatch, context = calls) => {
  const cua = dispatch(sky, { host: "codex", elicit: async () => true });
  const run = (name, args, pointer = true, abort) => context.run({ abort, get stopped() { return abort?.signal.aborted; }, meta: { "opensky/who": { color, darkColor: color, pointer } } }, () => cua.dispatch(name, args));
  return {
    read: (on) => run("getApp", { target: appId }, on),
    click: (x, y, on, abort) => run("app", { appId, method: "click", payload: { x, y } }, on, abort),
    end: () => sky.turnEnded(),
  };
};

async function field(fig, command) {
  const from = fig.events.length;
  fig.send(command);
  const event = () => fig.events.slice(from).find((e) => e[command]);
  if (!await until(event)) throw new Error("Missing editor response to " + command);
  return event();
}

function gaps(events) {
  const spans = [];
  let start;
  for (const e of events) {
    if (e.event === "NSWindowDidResignKeyNotification") start = e.uptime;
    if (e.event === "NSWindowDidBecomeKeyNotification" && start != null) {
      spans.push([start, e.uptime]);
      start = undefined;
    }
  }
  return spans;
}

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

async function typing(label, agent, maple, fig) {
  const prose = label === "prose";
  const seq = prose ? "the morning light came through the window, and the room felt warm. i made some tea and sat down to write a note. there was a pause, then the words came easily." : "asdfjklksaldfjak".repeat(6);
  for (const command of ["select", "caret"]) {
    const initial = await field(fig, command);
    const start = maple.events.length, front = fig.events.length;
    await agent.click(112, 128);
    if (!await until(() => maple.events.slice(start).some((e) => e.up))) throw new Error("No background mouse-up");
    const result = await field(fig, "keys");
    const kept = (e) => e.value === initial.value && same(e.selection, initial.selection) && e.editing;
    check(label + " leaves the " + (command === "select" ? "selection" : "caret") + " alone",
      kept(result) && fig.events.slice(front).filter((e) => e.event).every(kept), result);
  }

  await field(fig, "select");
  const from = maple.events.length, front = fig.events.length;
  const times = [], releases = [], waits = [];
  const hands = spawn(file("type"), [seq, prose ? "prose" : "steady"], { stdio: ["ignore", "pipe", "inherit"] });
  const finished = new Promise((resolve) => hands.on("close", resolve));
  createInterface({ input: hands.stdout }).on("line", (line) => {
    const [down, up] = line.split(" ").map(Number);
    times.push(down);
    releases.push(up);
  });
  if (!await until(() => times.length > 0)) throw new Error("No typing was sent");
  if (prose) {
    const abort = new AbortController();
    const signal = backend.pointer;
    let waiting = false;
    backend.pointer = (e) => { if (e.kind === "wait") waiting = true; return signal(e); };
    const stopped = agent.click(93, 120, true, abort).then(() => "sent", (e) => e.code);
    const sawWait = await until(() => waiting);
    backend.pointer = signal;
    const began = now();
    abort.abort();
    const result = await stopped;
    const elapsed = now() - began;
    check("Stop ends the background wait immediately", sawWait && result === "stopped" && elapsed < 100, { result, elapsed });
  }
  let clicks = 0, busy = 0, buttons = 0;
  while (times.length < seq.length && hands.exitCode == null) {
    // Both routes in the same window: an accessible button that works
    // during typing, then the part that only accepts posted mouse events.
    await agent.click(308, maple.last().height - 41);
    buttons++;
    const request = now();
    try {
      await agent.click((clicks + busy) % 2 ? 110 : 224, 120);
      waits.push(Math.round(now() - request));
      clicks++;
    } catch (error) {
      if (error.code !== "person_active") throw error;
      busy++;
    }
    await pause(40);
  }
  if (await finished !== 0 || times.length !== seq.length) throw new Error("Incomplete keyboard input");
  const delivered = await until(() => maple.events.slice(from).filter((e) => e.up).length === clicks &&
    maple.events.slice(from).filter((e) => e.saved).length === buttons);
  const concurrent = (e) => e.uptime >= times[0] && e.uptime <= times.at(-1);
  const buttonsDuring = maple.events.slice(from).filter((e) => e.saved && concurrent(e)).length;
  const rawDuring = maple.events.slice(from).filter((e) => e.press && concurrent(e)).length;
  const gapsMs = releases.slice(0, -1).map((up, i) => Math.round((times[i+1] - up)*1000));
  const landings = maple.events.slice(from).filter((e) => e.press).map((e) => ({
    quiet: Math.round(1000 * (e.uptime - releases.findLast((up) => up <= e.uptime))),
    next: Math.round(1000 * (times.find((down) => down > e.uptime) - e.uptime)),
  }));
  const final = await field(fig, "keys");
  const events = fig.events.slice(front), periods = gaps(events);
  const durations = periods.map(([a, b]) => Math.round((b-a)*1000*100)/100);
  const msDuringTyping = periods.reduce((total, [a,b]) => total + Math.max(0, Math.min(b, times.at(-1)) - Math.max(a, times[0])), 0) * 1000;
  const during = times.filter((t) => periods.some(([a,b]) => a <= t && t < b)).length;
  const typed = events.filter((e) => e.typed != null);
  const elsewhere = maple.events.slice(from).filter((e) => e.typed != null);
  const matches = (e, n) => e.editing && e.value === "left " + seq.slice(0, n) + " right" && same(e.selection, [5+n, 0]);
  const summary = { label, clicks, busy, buttons, buttonsDuring, rawDuring, delivered, sent: times.length, during, received: typed.length, elsewhere: elsewhere.length,
    waits, landings, keyChanges: periods.length, msDuringTyping: Number(msDuringTyping.toFixed(2)), msNotKey: durations, final,
    firstMismatch: typed.findIndex((e, i) => !matches(e, i+1)) };
  console.log("Typing through clicks", JSON.stringify(summary));
  writeFileSync(file(label + "-typing.json"), JSON.stringify({ ...summary, times, releases, gapsMs, periods }));
  check(label + " actually clicked behind the editor during typing", delivered && buttonsDuring > 0 && clicks + busy > 0 &&
    events.every((e) => e.front === fig.pid && e.active !== false));
  if (prose) {
    check("posted clicks land in natural pauses and none are refused", rawDuring > 0 && busy === 0 && during === 0, { rawDuring, busy, during, waits });
    check("the stopped click never arrives", !maple.events.slice(from).some((e) => e.press?.[0] === 93));
  } else if (label === "pointer") check("posted clicks give typing priority", rawDuring === 0 && during === 0);
  else check("the original helper sent raw presses during typing", rawDuring > 0);
  return final.key && matches(final, seq.length) && typed.length === seq.length && summary.firstMismatch === -1 && !elsewhere.length;
}

let earlier;
try {
  const maple = await stage("Maple"), fig = await stage("Fig");
  const { displays: [display] } = await backend.screenInfo();
  const mouse = await backend.cursor();
  const pixel = (picture, [x, y], width = display.width) => JSON.parse(person("pixel", picture, x + 6, y + 10, width));
  const mapSky = new Sky(backend), figSky = new Sky(backend);
  const first = session(mapSky, maple.program, "#E96214");
  const second = session(figSky, fig.program, "#16AA70");
  const source = (module) => import(path.resolve("before/src/" + module + ".mjs"));
  const oldSky = await source("sky"), oldBackend = await source("backends/macos");
  earlier = oldBackend.createMacosBackend({ binary: process.env.BEFORE_DRIVER });
  const base = session(new oldSky.Sky(earlier), maple.program, "#E96214", (await source("cua")).createDispatch, (await source("call-context")).calls);
  const beforeFocus = fig.events.length;
  await base.read();
  await base.click(74, 108);
  if (!await until(() => maple.events.some(({ press }) => press?.[0] === 74) && maple.events.some((e) => e.up))) throw new Error("Missing baseline press");
  fig.send("keys");
  if (!await until(() => fig.events.some((e) => e.keys))) throw new Error("Missing baseline focus report");
  console.log("The original helper, focus during a background press", fig.events.slice(beforeFocus));
  const x = 132, y = 116;
  const tip = () => [maple.last().left + x, maple.last().top + y];
  const frontAt = fig.events.length;
  await first.read();
  await second.read();
  check("showing two pointers leaves the keys alone", fig.last().key && fig.events.slice(frontAt).every((e) => e.key !== false));
  await first.click(x, y);
  check("the app got the requested click", await until(() => maple.events.some(({ press }) => press?.[0] === x && press[1] === y)), maple.events);
  await pause(550);
  const both = photo("two");
  const other = figSky.trees.get(figSky.lastResolvedAppId).windowRef;
  const otherTip = [other.screenX + other.width / 2, other.screenY + other.height / 2];
  check("the pointer stands where the click went", orange(pixel(both, tip())), pixel(both, tip()));
  check("a second app has its own pointer", green(pixel(both, otherTip)), pixel(both, otherTip));
  const shot = await backend.screenPicture({ display, path: file("model.jpeg") });
  check("neither pointer is in the model's picture", shot.path && !orange(pixel(shot.path, tip())) && !green(pixel(shot.path, otherTip)), shot.error);
  const appShot = await backend.screenshot({ app: { id: maple.program }, path: file("app.jpeg") });
  check("the app picture has no pointer", appShot.path && !orange(pixel(appShot.path, [x,y], appShot.width)), appShot.error);
  const targets = [[108, 93], [270, 165], [x, y]];
  const from = maple.events.length;
  for (const [px, py] of targets) await first.click(px, py);
  check("each background press arrived in order", await until(() => {
    const presses = maple.events.slice(from).filter((e) => e.press).map((e) => e.press);
    return JSON.stringify(presses) === JSON.stringify(targets) && maple.events.slice(from).filter((e) => e.up).length === targets.length;
  }));
  fig.send("keys");
  if (!await until(() => fig.events.slice(frontAt).some((e) => e.keys))) throw new Error("Missing focus report after mouse up");
  const frontStayed = fig.events.slice(frontAt).every((e) => e.active !== false && e.front === fig.pid);
  const baseline = await typing("before", base, maple, fig);
  const current = await typing("pointer", first, maple, fig);
  check("the window in front kept the keys", frontStayed && current, { baseline, current });
  check("all the words, spaces, punctuation and caret positions arrive in order", await typing("prose", first, maple, fig));
  await second.read();
  await first.click(x, y);
  const still = await backend.cursor();
  check("the person's pointer did not move", still.X === mouse.X && still.Y === mouse.Y);
  for (const way of ["private", "session", "default", "number", "hit", "appkit"]) {
    const start = maple.events.length, front = fig.events.length;
    execFileSync(file("press"), [maple.pid, maple.last().number, ...tip(), way].map(String));
    maple.send("keys");
    fig.send("keys");
    await until(() => maple.events.slice(start).some((e) => e.keys) && fig.events.slice(front).some((e) => e.keys));
    console.log("Background event", way, "presses", JSON.stringify(maple.events.slice(start).filter((e) => e.press).map((e) => e.press)),
      "key changes", fig.events.slice(front).filter((e) => e.event).length);
  }
  fig.send("menu");
  if (await until(() => fig.events.some((e) => e.menu))) {
    const menu = photo("menu");
    check("the pointer is above the app's open menu", green(pixel(menu, otherTip)), fig.events.find((e) => e.menu));
  } else check("the app opened its menu at the pointer", false);
  if (!await until(() => fig.events.some((e) => e.closed))) throw new Error("the menu did not close");
  fig.send("cover");
  if (!await until(() => fig.last().left === maple.last().left)) throw new Error("the covering window did not move");
  await pause(300);
  const covered = photo("covered");
  check("another window covers it", pixel(covered, tip()).every((v) => v < 110), pixel(covered, tip()));
  check("the front window took its own pointer along", green(pixel(covered, [otherTip[0] - 420, otherTip[1]])));
  fig.send("home");
  const old = tip();
  maple.send("move");
  if (!await until(() => tip()[0] !== old[0] && fig.last().left > 400)) throw new Error("the apps did not move");
  await pause(350);
  const moved = photo("moved");
  check("it goes with the window without another act", orange(pixel(moved, tip())) && !orange(pixel(moved, old)), pixel(moved, tip()));
  await second.end();
  await pause(500);
  const alone = photo("one");
  check("one agent ending leaves the other", !green(pixel(alone, otherTip)) && orange(pixel(alone, tip())));
  const before = maple.events.length;
  person("click", tip()[0] + 6, tip()[1] + 10);
  check("a person's click goes through the arrow", await until(() => maple.events.slice(before).some((e) => e.press)));
  person("move", 20, 40);
  await pause(1100);
  await first.click(x, y, false);
  await pause(250);
  check("the host can turn it off", !orange(pixel(photo("off"), tip())));

  // The same attached app call through dispatch and both actual helpers.
  // Interleave to keep changes in runner load from favouring one version.
  await base.read();
  await first.read();
  const results = [[], []];
  const clicks = maple.events.filter((e) => e.press).length;
  for (let i = 0; i < 44; i++) {
    for (const index of i % 2 ? [1, 0] : [0, 1]) {
      const t = now();
      await [base, first][index].click(i % 2 ? x : x + 130, y);
      if (i >= 4) results[index].push(now() - t);
    }
  }
  check("every measured press reached the app", await until(() => maple.events.filter((e) => e.press).length === clicks + 88));
  times.row("Attached click before", results[0]);
  times.row("Attached click with the pointer", results[1]);
  writeFileSync(file("timings.json"), JSON.stringify(times.rows));
  maple.send("mini");
  check("the window minimised", await until(() => maple.last().mini));
  await pause(700);
  check("no arrow is left when minimised", !orange(pixel(photo("minimised"), tip())));
  if (problems.length) throw new Error(problems.join(", "));
} finally {
  await earlier?.close();
  await backend.close();
  for (const child of children) child.kill();
}
