// Same runner, Chrome process, profile and page. Rotate the first observer
// so normal changes to Chrome's tab strip can be seen with either helper.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { chromePage } from "../desktop-proof/chrome-page.mjs";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted" || process.platform !== "linux") {
  throw new Error("A GitHub-hosted Linux desktop only");
}
const out = path.resolve(process.argv[2]);
mkdirSync(out, { recursive: true });
const file = (name) => path.join(out, name);
const tool = (...args) => execFileSync("xdotool", args, { encoding: "utf8", timeout: 10000 }).trim();
const actors = [];
const children = [];
const rows = [];
const previous = new Map();
async function actor(directory, label, pointer) {
  const src = (name) => import(path.resolve(directory, "src", name + ".mjs"));
  const { createLinuxBackend } = await src("backends/linux");
  const { Sky } = await src("sky");
  const { calls } = await src("call-context");
  const { createDispatch } = await src("cua");
  const { createAccess, createMemoryAccessHost } = await src("access");
  const backend = createLinuxBackend();
  const tree = backend.tree;
  let latest;
  backend.tree = async (...args) => (latest = await tree(...args));
  const sky = new Sky(backend);
  const host = createMemoryAccessHost(() => "session");
  const access = createAccess({ ask: (request) => host.ask(request) });
  const cua = createDispatch(sky, { host: "moss", access: () => access });
  const call = (method, payload) => calls.run({ meta: { "moss/session": label, "opensky/who": { pointer } } },
    () => cua.dispatch("app", { appId: "google-chrome", method, payload }));
  const read = async () => {
    const { value } = await call("getAXState", { disableDiffing: true, emit: false });
    const tree = sky.trees.get(sky.lastResolvedAppId);
    if (!/button Save/.test(value) || !/OpenSky page/.test(value)) throw new Error(label + " lost the fixture page");
    return { text: value, page: JSON.stringify(chromePage(latest)), window: tree.windowRef.id, tabs: tree.nodes.filter((n) => n.role === "page tab").map((n) =>
      ({ number: n.index, name: n.name, description: n.description, states: n.states })) };
  };
  const drag = () => call("drag", { from_x: 300, from_y: 300, to_x: 380, to_y: 340 });
  actors.push({ label, sky, backend, pointer, read, drag });
  await backend.doctor();
}

async function windowNamed(pattern) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    try {
      const id = tool("search", "--onlyvisible", "--name", pattern).split("\n")[0];
      if (id) return id;
    } catch { /* not mapped */ }
    await pause(100);
  }
  throw new Error("No window for " + pattern);
}

function delta(a, b) {
  if (a.text === b.text) return { equal: true };
  const left = a.text.split("\n"), right = b.text.split("\n");
  const changed = left.flatMap((line, i) => line === right[i] ? [] : [[line, right[i]]]);
  return { equal: false, count: changed.length, examples: changed.slice(0, 5), before: a.tabs, after: b.tabs };
}

try {
  await actor("before", "117bb3c", false);
  await actor("pointer-head", "90af2a0-off", false);
  await actor("pointer-head", "90af2a0-on", true);
  children.push(spawn("python3", ["scripts/desktop-proof/person.py", file("person.txt")]));
  const person = await windowNamed("^Person$");
  const profile = "--user-data-dir=" + file("chrome-profile");
  const page = pathToFileURL(path.resolve("scripts/desktop-proof/page.html")).href;
  writeFileSync(file("tab.html"), "<title>Own tab</title><button>Press me</button>");
  children.push(spawn("google-chrome", [profile, "--no-first-run", "--no-default-browser-check", page], { stdio: "ignore" }));
  const chrome = await windowNamed("^OpenSky page");
  tool("windowactivate", "--sync", chrome, "key", "Page_Down");
  tool("windowactivate", "--sync", person);
  await pause(1200);
  for (let round = 0; round < 12; round++) {
    // Exercise the same return to an existing page after closing another tab
    // as the ordinary desktop proof. Only the local fixture pages are used.
    execFileSync("google-chrome", [profile, pathToFileURL(file("tab.html")).href], { stdio: "ignore", timeout: 10000 });
    const tab = await windowNamed("^Own tab");
    tool("windowactivate", "--sync", tab, "key", "ctrl+w");
    await windowNamed("^OpenSky page");
    tool("windowactivate", "--sync", person);
    await pause(1200);
    for (let offset = 0; offset < actors.length; offset++) {
      const { label, read, drag, sky, backend, pointer } = actors[(round + offset) % actors.length];
      const first = await read();
      const shown = await backend.pointer?.({ id: "unused", kind: "hide" });
      const visible = Object.values(shown?.windows ?? {}).length;
      if (Boolean(visible) !== pointer) throw new Error(label + " unexpected drawing count " + visible);
      await pause(500);
      const before = await read();
      let said = "";
      try { await drag(); } catch (error) { said = error.message; }
      const after = await read();
      if (!/doesn't take .* in the background\. Nothing was done\./.test(said) || !said.includes("cua.screen")) throw new Error(label + " unexpected reply " + said);
      if (tool("getactivewindow") !== person || after.window !== before.window) throw new Error("The app or window changed");
      const last = previous.get(label);
      const row = { round, label, visible, pageUnchanged: before.page === after.page, quiet: delta(first, before), drag: delta(before, after),
        betweenTabs: last ? delta(last, first) : null };
      previous.set(label, after);
      rows.push(row);
      writeFileSync(file("comparisons.jsonl"), JSON.stringify(row) + "\n", { flag: "a" });
      console.log("Trial", round, label, "windows", visible, "quiet changes", row.quiet.count ?? 0, "drag changes", row.drag.count ?? 0);
      if (!row.drag.equal || !row.quiet.equal) console.log(JSON.stringify(row).slice(0, 900));
      sky.pointer?.end();
      await backend.releaseKeys();
    }
  }
  for (const { label } of actors) {
    const trials = rows.filter((r) => r.label === label);
    console.log("Summary", label, trials.length, "unchanged pages", trials.filter((r) => r.pageUnchanged).length,
      "quiet differences", trials.filter((r) => !r.quiet.equal).length,
      "drag differences", trials.filter((r) => !r.drag.equal).length, "between tab cycles", trials.filter((r) => r.betweenTabs?.equal === false).length);
  }
  if (rows.some((row) => !row.pageUnchanged)) throw new Error("The document changed during a refused drag.");
} finally {
  for (const child of children) child.kill();
  for (const { backend } of actors) await backend.close();
}
