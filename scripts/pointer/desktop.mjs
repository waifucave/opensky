// Use the same ordinary windows and the same independent pixel and click
// readers as the screen sign. A GitHub-hosted desktop only.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DriverClient } from "../../src/backends/driver-client.mjs";
import { pointerArt } from "../../src/pointer.mjs";
import { gallery } from "./states.mjs";
import { createRun, now } from "../../bench/lib.mjs";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") throw new Error("A GitHub-hosted runner only");
const windows = process.platform === "win32", out = path.resolve(process.argv[2]);
const file = (name) => path.join(out, name);
const tool = (name) => path.resolve("scripts/pill", name);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
mkdirSync(out, { recursive: true });
if (windows) execFileSync(path.join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
  ["/nologo", "/target:winexe", "/out:" + file("tools.exe"), "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", tool("tools.cs")], { stdio: "inherit" });
const log = file("stage.jsonl");
let stage;
const person = (...args) => execFileSync(windows ? file("tools.exe") : "python3", [...(windows ? [] : [tool("person.py")]), ...args.map(String)], { encoding: "utf8" }).trim();
const last = () => existsSync(log) && JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1));
const client = windows ? new DriverClient("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.resolve("drivers/windows/driver.ps1")])
  : new DriverClient("python3", ["-u", path.resolve("drivers/linux/driver.py")]);
execFileSync(client.command, client.args, {
  env: { ...process.env, OPENSKY_POINTER_PICTURES: out }, input: gallery(), timeout: 60000,
});
const problems = [];
function check(what, ok, more = "") {
  console.log(ok ? "ok" : "NOT", what, more);
  if (!ok) problems.push(what);
}
async function until(test) {
  const end = Date.now() + 5000;
  while (!test() && Date.now() < end) await sleep(20);
  return Boolean(test());
}
const pixel = (picture, x, y) => JSON.parse(person("pixel", picture, x + 6, y + 10));
const orange = ([r,g,b]) => r > 165 && r >= g && g > b + 32 && r > b + 100 && b < 110;
try {
  await client.request("ping", {}, 60000);
  if (windows) stage = spawn(file("tools.exe"), ["stage", log, "button"]);
  else {
    // Bootstrap the isolated bus explicitly. A lookup alone can return while
    // GTK is still discovering the bus through the root window. Use a short-
    // lived registry client, so it cannot block the app during registration.
    const address = execFileSync("python3", ["-c", `
import gi
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, Gio
bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
address = bus.call_sync("org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress",
                        None, None, Gio.DBusCallFlags.NONE, 2000, None).unpack()[0]
Atspi.get_desktop(0).get_child_count()
print(address)
`], { encoding:"utf8" }).trim();
    if (!address.startsWith("unix:")) throw new Error("Missing accessibility bus");
    stage = spawn("python3", [tool("stage.py"), log, "button"], {
      stdio:"inherit", env:{ ...process.env, GDK_BACKEND:"x11", GTK_USE_PORTAL:"0", AT_SPI_BUS_ADDRESS:address },
    });
  }
  if (!await until(() => last()?.key)) throw new Error("The stage did not open " + JSON.stringify({ exit:stage.exitCode, last:last() }));
  const { displays: [display] } = await client.request("screen_info");
  const query = windows ? "tools" : tool("stage.py");
  const id = "first", color = "#E96214";
  const pointer = { id, ...pointerArt("think", color), at: [202,153] };
  const mouse = await client.request("cursor");
  const { snapshot } = await client.request("tree", { query, pointer });
  const window = snapshot.windowRef;
  console.log("The target", window);
  await sleep(500);
  const x = window.screenX + 202, y = window.screenY + 153;
  const signal = (event) => client.request("pointer", { pointer: { id, ...event } });
  const state = async (name) => windows ? client.request("pointer_picture", { pointerId: id, path: file(name + ".png") })
    : { number: (await signal({ kind: "rest" })).windows[id]?.[0] };
  const where = (id) => JSON.parse(person("windows", id))[0];
  const drawn = await state("think");
  const at = where(drawn.number);
  check("the pointer stands at the requested point", at && at.x + at.width / 2 === x && at.y + at.height / 2 === y, at);
  check("the app kept the keys", last().key);
  const after = await client.request("cursor");
  check("the person's pointer did not move", JSON.stringify(mouse) === JSON.stringify(after));
  if (windows) {
    check("it is immediately above its app", drawn.above, drawn);
    check("the drawing has this agent's colour", orange(pixel(file("think.png"), at.width / 2, at.height / 2)));
  } else {
    person("photo", file("shown.png"));
    check("the person sees the tinted arrow", orange(pixel(file("shown.png"), x, y)), pixel(file("shown.png"), x, y));
  }
  for (const [name, place] of [["whole", display], ["area", { ...display, area: { x: 90, y: 80, width: 300, height: 190 } }]]) {
    const { path: image } = await client.request("screen_picture", { display: place, path: file(name + ".png") });
    check("no arrow in the model's " + name + " picture", !orange(pixel(image, x - (place.area?.x ?? 0), y - (place.area?.y ?? 0))));
  }
  const app = await client.request("screenshot", { query, path: file("app.png") });
  check("no arrow in the app picture", !orange(pixel(app.path, 202, 153)));
  const save = snapshot.nodes.find((node) => node.name === "Save");
  if (!save) throw new Error("No Save button in the list");
  const to = [save.bounds.x + save.bounds.width / 2, save.bounds.y + save.bounds.height / 2];
  const input = { query, windowRef: window, x: window.screenX + to[0], y: window.screenY + to[1], button: "left", count: 1, elementIndex: save.index };
  const times = createRun("attached-pointer");
  const samples = [[], []];
  const saved = () => existsSync(log + ".saved") ? readFileSync(log + ".saved", "utf8").length : 0;
  for (let n = 0; n < 22; n++) {
    for (const index of n % 2 ? [1, 0] : [0, 1]) {
      const start = now();
      await client.request("click", index ? { ...input, pointer: { id, ...pointerArt("click", color), window, at: to } } : input);
      if (n >= 2) samples[index].push(now() - start);
    }
  }
  check("all measured clicks reached Save", await until(() => saved() === 44), saved());
  times.row("Driver click without a drawing", samples[0]);
  times.row("Driver click with the pointer", samples[1]);
  writeFileSync(file("timings.jsonl"), times.rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const clicked = where(drawn.number);
  check("the pointer landed at Save", clicked && clicked.x + clicked.width / 2 === Math.round(input.x) &&
    clicked.y + clicked.height / 2 === Math.round(input.y), { clicked, to });
  await signal({ ...pointerArt("rest", color), at: [202,153], window });
  await sleep(100);
  person("click", x + 6, y + 10);
  check("the person can click through it", await until(() => last().presses > 0));
  if (windows) writeFileSync(log + ".move", "");
  else execFileSync("xdotool", ["windowmove", String(window.id), "0", "76"]);
  check("it follows a moved window", await until(() => where(drawn.number)?.y === at.y + 76), where(drawn.number));
  if (windows) writeFileSync(log + ".mini", "");
  else execFileSync("xdotool", ["windowminimize", String(window.id)]);
  check("it is gone while the app is minimised", await until(() => !where(drawn.number)));
  await signal({ kind: "done" });
  if (problems.length) throw new Error(problems.join(", "));
} finally {
  await client.close();
  stage?.kill();
}
