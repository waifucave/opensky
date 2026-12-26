// The pill as real windows on a runner's own screen: where it stands, whom a press reaches, and what its Stop does. It draws windows and moves the pointer,
// so a GitHub-hosted runner only, never someone's screen.
//   node scripts/pill/run.mjs <folder>
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { DriverClient, SocketClient } from "../../src/backends/driver-client.mjs";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
  console.error("pill: it opens windows on the screen: a GitHub-hosted runner only");
  process.exit(2);
}
const out = path.resolve(process.argv[2]), here = import.meta.dirname, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
mkdirSync(out, { recursive: true });
const mac = process.platform === "darwin", windows = process.platform === "win32", drivers = path.join(here, "../../drivers");
const tools = path.join(out, "tools.exe");
if (mac) for (const name of ["stage", "person"]) execFileSync("swiftc", ["-o", path.join(out, name), path.join(here, `${name}.swift`)]);
if (windows) {
  execFileSync(path.join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"), ["/nologo", "/target:winexe", `/out:${tools}`, "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", path.join(here, "tools.cs")], { stdio: "inherit" });
}
const [stageCommand, personCommand, driverCommand] = mac ? [[path.join(out, "stage")], [path.join(out, "person")], [process.env.OPENSKY_DRIVER]]
  : windows ? [[tools, "stage"], [tools], ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(drivers, "windows/driver.ps1")]]
    : [["python3", path.join(here, "stage.py")], ["python3", path.join(here, "person.py")], ["python3", "-u", path.join(drivers, "linux/driver.py")]];
const problems = [];
const check = (what, ok, more = "") => { console.log(`pill: ${ok ? "ok" : "NOT"} ${what}${more === "" ? "" : ` (${JSON.stringify(more)})`}`); if (!ok) problems.push(what); };
const person = (...args) => execFileSync(personCommand[0], [...personCommand.slice(1), ...args.map(String)], { encoding: "utf8" }).trim();
const file = path.join(out, "stage.jsonl");
const stage = spawn(stageCommand[0], [...stageCommand.slice(1), file], { stdio: "inherit" });
const lines = () => readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const now = () => lines().at(-1);
const helper = new DriverClient(driverCommand[0], driverCommand.slice(1));
const heard = [];
helper.onEvent = (event, message) => heard.push([event, message.owner]);
const until = async (done, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (done()) return true; await sleep(20); } return false; };
const photo = (name) => { const to = path.join(out, `${name}.png`); if (mac) execFileSync("screencapture", ["-x", "-t", "png", to]); else person("photo", to); return to; };
const MAPLE = { name: "Maple", color: "#D15F0C" };

try {
  await until(() => existsSync(file) && now()?.key === true, 8000);
  const info = await helper.request("screen_info"), display = info.displays[0];
  console.log(`pill: the display ${JSON.stringify(display)}`);
  const from = lines().length - 1;
  // Linux has one window, and says where Stop is in it.
  // Every word about it has a higher number, and an owner their own, whom an act names (src/pill.mjs).
  let word = 0, owner = 7;
  const shows = async (who) => { const said = await helper.request("pill", { number: ++word, owner, ...who }); stopIn = said.stop; return said.windows; };
  let stopIn;
  const seenHere = process.env.COMPOSITOR === "without";
  const picture = async (name, area) => { const to = path.join(out, `${name}.png`); const said = await helper.request("screen_picture", { display: area ? { ...display, area } : display, path: to }); return { to, sign: said.sign }; };
  const bare = !mac && !windows ? await picture("bare") : null;
  let numbers = await shows({ ...MAPLE, seconds: 60 });
  await sleep(1500);
  console.log(`pill: its windows ${JSON.stringify(numbers)}`);
  helper.child?.on("exit", (code, signal) => console.log(`pill: the helper ended (${code}, ${signal})\n${helper.stderr}`));
  const where = () => { const all = JSON.parse(person("windows", ...numbers)); const words = all.find((one) => one.number === numbers[0]); return { words, stop: stopIn && words ? { x: words.x + stopIn[0], y: words.y + stopIn[1], width: stopIn[2], height: stopIn[3] } : all.find((one) => one.number === numbers[1]) }; };
  const middle = (one) => [Math.round(one.x + one.width / 2), Math.round(one.y + one.height / 2)];
  const home = where();
  if (!home.words || !home.stop) console.log(`pill: every window\n${(mac ? person("all") : "")}\nthe helper said: ${helper.stderr}`);
  photo("shown");
  check("it is on the screen, its Stop inside it", Boolean(home.words && home.stop) && home.stop.x > home.words.x && home.stop.x + home.stop.width < home.words.x + home.words.width
    && Math.abs(home.stop.y + home.stop.height / 2 - home.words.y - home.words.height / 2) <= 1, home);
  check("it is at the top centre", Math.abs(middle(home.words)[0] - display.width / 2) <= 1 && home.stop.y > (mac ? 24 : 0) && home.stop.y < 70);
  check("the window in front keeps the keys", now().active && now().key && lines().slice(from).every((one) => one.key));
  const seen = path.join(out, "shown.png");
  const onWords = [home.stop.x - 7, middle(home.stop)[1]], onStop = middle(home.stop);
  const orange = (rgb) => rgb[0] > 150 && rgb[1] < 120 && rgb[2] < 60;
  // (Windows leaves it out of every picture, a photograph's too.)
  if (windows) await helper.request("pill_picture", { path: path.join(out, "drawn.png") });
  else check("a photograph of the screen shows it", orange(JSON.parse(person("pixel", seen, ...onWords, display.width))), person("pixel", seen, ...onWords, display.width));
  // Without a compositor X11 can't leave it out: the reply says where it is.
  const seenThere = process.env.COMPOSITOR === "without";
  if (seenThere) {
    const { sign } = await helper.request("screen_picture", { display, path: path.join(out, "agent.png") });
    check("the reply says where it is in the picture", sign?.[0] === home.words.x && sign[1] === home.words.y && sign[2] === home.words.width && sign[3] === home.words.height, sign);
  } else for (const [name, place, at] of [["the agent's picture leaves it out", display, onWords], ["and so does a cut-out area of it", { ...display, area: { x: 0, y: 0, width: display.width, height: 200 }, output: { width: display.width, height: 200 } }, onWords]]) {
    const picture = await helper.request("screen_picture", { display: place, path: path.join(out, `agent-${name.length}.${mac ? "jpeg" : "png"}`) });
    const rgb = picture.path ? JSON.parse(person("pixel", picture.path, ...at, display.width)) : [];
    check(name, picture.path !== undefined && !orange(rgb), picture.error ?? rgb);
  }

  // X11: what lies under it is there point for point, its Stop's place too, whole and cut out; on the desktop's bare ground nobody has it, and that is said.
  if (bare) {
    const place = home.words;
    if (!seenHere) {
      const same = (one, x, y) => Number(person("differs", bare.to, one.to, place.x, place.y, place.width, place.height, x, y));
      const whole = await picture("under"), cut = await picture("under-cut", { x: place.x - 10, y: 0, width: place.width + 20, height: 120 });
      check("the agent's picture has under it just what is there", whole.sign === undefined && same(whole, 0, 0) === 0, whole.sign ?? same(whole, 0, 0));
      check("and so has a cut-out area", cut.sign === undefined && same(cut, place.x - 10, 0) === 0, cut.sign ?? same(cut, place.x - 10, 0));
    }
    await helper.request("pill_card", { card: { x: display.width / 2 - 200, y: 0, width: 400, height: Math.round(display.height * 0.7) } });
    await sleep(300);
    const low = await picture("on-the-ground");
    check("over the desktop's bare ground its place is said", low.sign?.[1] > display.height * 0.6, low.sign);
    await helper.request("pill_card", {});
    await sleep(200);
  }

  let before = now().presses;
  person("click", middle(home.words)[0] - 60, onWords[1]);
  check("a press on its words reaches what lies under it", await until(() => now().presses === before + 1), now().presses);
  check("and is no Stop", heard.length === 0);
  person("move", ...onStop);
  await sleep(400);
  photo("pointer-on-stop");
  person("move", 300, 500);
  await sleep(1500);

  before = now().presses;
  const act = await helper.request("screen_input", { kind: "click", x: onStop[0], y: onStop[1], button: "left", count: 1 }).catch((error) => error);
  check("the agent's own click where Stop stood reaches what lies there", !(act instanceof Error) && await until(() => now().presses === before + 1), act instanceof Error ? act.message : now().presses);
  check("and is no Stop either", heard.length === 0);
  const aside = where();
  check("the pill stood aside for it", aside.stop.x !== home.stop.x || aside.stop.y !== home.stop.y, aside.stop);
  photo("aside");
  await sleep(300);
  await helper.request("screen_input", { kind: "click", x: 300, y: Math.round(display.height / 2) - 60, button: "left", count: 1 });
  check("and is back at its place with the next act elsewhere", where().stop.x === home.stop.x && where().stop.y === home.stop.y);
  check("no press of any of this took the keys", now().key && now().active);

  await helper.request("pill_card", { card: { x: display.width / 2 - 200, y: 0, width: 400, height: 180 } });
  await sleep(200);
  check("it goes below the host's card", where().stop.y > 184, where().stop.y);
  await helper.request("pill_card", {});
  await sleep(200);
  check("and up again when the card closes", where().stop.y === home.stop.y);

  await sleep(1000);
  const began = Date.now();
  const act8 = { owner, kind: "click", x: 300, y: Math.round(display.height / 2) - 60, button: "left", count: 1, duration: 8 };
  const long = helper.request("screen_input", act8).then(() => Date.now(), () => Date.now());
  await sleep(900);
  person("click", ...onStop);
  const pressedAt = Date.now();
  check("the person's press on Stop is heard while an act runs, and whose it was", await until(() => heard.length === 1, 4000) && heard[0][1] === owner, heard);
  const ended = await long;
  check("the act that ran ends at once", ended - pressedAt < 1000 && ended - began < 6000, { afterThePress: ended - pressedAt, whole: ended - began });
  await sleep(200);
  check("the pill is gone", JSON.parse(person("windows", ...numbers)).length === 0);
  check("the press took no keys from the window in front", now().key && now().active);
  await sleep(1000);
  before = now().presses;
  const refused = await helper.request("screen_input", { owner, kind: "click", x: 300, y: Math.round(display.height / 2) - 60, button: "left", count: 1 }).catch((error) => error);
  check("nothing more is pressed for that one", refused?.code === "stopped" && now().presses === before, refused?.code);
  if (!mac) {
    const edit = await helper.request("type_text", { query: info.front?.id, text: "example", keys: "ask", editOwner: owner }).catch((error) => error);
    check("the same Stop reaches an attached edit without a keyboard claim", edit?.code === "stopped", edit?.code);
  }
  const again = await helper.request("pill", { number: ++word, owner, ...MAPLE, seconds: 60 });
  check("nor are they named again", again.stopped === true && JSON.parse(person("windows", ...numbers)).length === 0, again);
  owner = 8;
  const older = await helper.request("pill", { number: 1, owner, ...MAPLE, seconds: 60 });
  check("an older word changes nothing", older.applied === false && JSON.parse(person("windows", ...numbers)).length === 0, older);
  const unsigned = await helper.request("screen_input", { owner, kind: "click", x: 300, y: Math.round(display.height / 2) - 60, button: "left", count: 1 }).catch((error) => error);
  check("no input goes out for one whose sign isn't there", unsigned?.code === "sign_lost" && now().presses === before, unsigned?.code);
  await shows({ ...MAPLE, seconds: 60 });
  await helper.request("screen_input", { owner, kind: "click", x: 300, y: Math.round(display.height / 2) - 60, button: "left", count: 1 });
  check("the next one works", await until(() => now().presses === before + 1));

  numbers = await shows({ name: "MOSS", color: "#1767D2", seconds: 1.5 });
  await sleep(600);
  photo("session");
  check("another one is named in their own colour", JSON.parse(person("windows", ...numbers)).length === numbers.length && numbers.length > 0);
  await sleep(1600);
  check("it goes by itself when its time is over", JSON.parse(person("windows", ...numbers)).length === 0);

  writeFileSync(`${file}.full`, "");
  if (await until(() => now().full === true, 6000)) {
    await sleep(2500);
    numbers = await shows({ ...MAPLE, seconds: 20 });
    await sleep(600);
    photo("full-screen");
    const there = where();
    check("over an app in full screen it stands lower", there.stop !== undefined && there.stop.y >= 60, there.stop);
  } else console.log("pill: this runner never gave the window full screen");

  if (mac) {
    // Over a socket, as the signed helper runs: its connection goes while the sign is drawn anew.
    const at = path.join(tmpdir(), `pill-${process.pid}.sock`);
    const served = spawn(driverCommand[0], ["--socket", at, "--idle-exit", "60"], { stdio: "inherit" }), client = new SocketClient({ socketPath: at });
    try {
      await until(() => existsSync(at));
      const { windows: over } = await client.request("pill", { number: 1, owner: 9, ...MAPLE, seconds: 86400 });
      const there = () => JSON.parse(person("windows", ...over)).length;
      check("over a socket it stands too", await until(() => there() === over.length, 3000), over);
      const again = client.request("pill", { number: 2, owner: 9, ...MAPLE, seconds: 86400 }).then(() => "answered", (error) => error.code);
      // (Cut as soon as it is written: an answer takes the helper no 20 ms.)
      while (client.waiting().size === 0) await null;
      client.socket.destroy();
      await until(() => !client.connected);
      check("the word that was lost is not said again", await again === "driver_dropped", await again);
      check("it goes with its connection", await until(() => there() === 0, 3000));
      await client.request("release_keys");
      await sleep(1000);
      check("and no later connection brings it back", there() === 0);
    } finally {
      await client.close();
      served.kill();
    }
  }
} catch (error) {
  problems.push(error.stack ?? String(error));
  console.error(error);
} finally {
  await helper.close();
  stage.kill();
}
// What the system wrote down of a helper that crashed: the thread that did.
const reports = path.join(homedir(), "Library/Logs/DiagnosticReports");
if (problems.length > 0) {
  await sleep(4000);
  for (const name of existsSync(reports) ? readdirSync(reports).filter((one) => /^opensky-helper.*\.ips$/.test(one)) : []) {
    const report = JSON.parse(readFileSync(path.join(reports, name), "utf8").split("\n").slice(1).join("\n"));
    const thread = report.threads?.find((one) => one.triggered);
    console.log(`pill: crash ${JSON.stringify(report.exception)} ${JSON.stringify(report.asi ?? {})}\n${(thread?.frames ?? []).slice(0, 30).map((one) => `  ${report.usedImages?.[one.imageIndex]?.name} ${one.symbol ?? one.imageOffset}`).join("\n")}`);
  }
}
console.log(problems.length === 0 ? "pill: all right" : `pill: ${problems.length} problem(s)`);
process.exit(problems.length === 0 ? 0 : 1);
