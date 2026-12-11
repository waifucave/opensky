// list_apps with and without the Spotlight cache. No app on the screen is touched.
//   node bench/list-apps-cache.mjs --before <OpenSky Helper.app> --after <OpenSky Helper.app> [--n 30]
//
// 1. Same reply: both helpers answer list_apps (runningOnly false and true) side by side and
//    the replies must be deep-equal, on a miss and on hits.
// 2. Time: N calls each, median / p90 / max, with the helper's own split.
// 3. Invalidation by an app launch, with --launch-app <regular app> only (phase B): after a
//    hit, the app is opened in the background and the next list_apps must be a miss
//    (a Spotlight query: waitMs ≥ 20).
// 4. Age: after the cache's age bound passes, the next call is a miss.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { SocketClient } from "../src/backends/driver-client.mjs";
import { createRun, flag, now, refuseIfBusy } from "./lib.mjs";

refuseIfBusy();
const argv = process.argv.slice(2);
const before = path.resolve(String(flag(argv, "before", "")));
const after = path.resolve(String(flag(argv, "after", "")));
const N = Number(flag(argv, "n", 30));
const ageSeconds = Number(flag(argv, "age", 10));
for (const app of [before, after]) {
  if (!existsSync(app)) {
    console.error(`missing ${app}`);
    process.exit(2);
  }
}
const work = path.join(process.env.TMPDIR ?? "/tmp", "spd-cache");
mkdirSync(work, { recursive: true });
const run = createRun("list-apps-cache", { before, after, N, ageSeconds });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function launch(app, sock, idleExit) {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/open", ["-g", "-j", "-n", "-a", app, "--env", "OPENSKY_TIMING=1", "--args", "--socket", sock, "--idle-exit", String(idleExit), "--data", work], { stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => resolve({ failure: null }));
  });
}

function client(app, name, idleExit = 3) {
  const sock = path.join(work, `${name}.sock`);
  rmSync(sock, { force: true });
  const records = [];
  const c = new SocketClient({ socketPath: sock, appPath: app, idleExit, launcher: ({ app: bundle, socketPath }) => launch(bundle, socketPath, idleExit) });
  c.onReply = (record) => records.push(record);
  return { c, records, sock };
}

async function timedList(entry, runningOnly) {
  entry.records.length = 0;
  const started = now();
  const result = await entry.c.request("list_apps", { runningOnly }, 20000);
  return { ms: now() - started, result, timing: entry.records[0]?.timing ?? null };
}

const old = client(before, "before");
const neu = client(after, "after");

// 1. Same reply, miss and hits, both modes.
for (let round = 0; round < 3; round += 1) {
  for (const runningOnly of [false, true]) {
    const a = await timedList(old, runningOnly);
    const b = await timedList(neu, runningOnly);
    assert.deepEqual(b.result, a.result, `round ${round} runningOnly:${runningOnly}: replies differ`);
  }
}
run.note("same reply as the uncached helper (3 rounds × both modes, miss and hits)", true);

// 2. Time.
for (const [label, entry] of [["before (no cache)", old], ["after (cache)", neu]]) {
  for (const runningOnly of [false, true]) {
    const samples = [];
    const waits = [];
    for (let i = 0; i < N; i += 1) {
      const one = await timedList(entry, runningOnly);
      samples.push(one.ms);
      waits.push(one.timing?.waitMs ?? 0);
    }
    run.row(`${label} list_apps runningOnly:${runningOnly}`, samples);
    run.row(`${label} list_apps runningOnly:${runningOnly} · helper wait (Spotlight)`, waits);
  }
}

// 3. Invalidation by an app launch. NSWorkspace does not announce background-only apps such as
// the helper itself, so this needs a regular app: phase B only (`--launch-app Calculator`).
const launchApp = flag(argv, "launch-app", null);
if (launchApp) {
  const runningNow = (await neu.c.request("list_apps", { runningOnly: true })).apps;
  const wanted = String(launchApp).toLowerCase();
  const isIt = (app) => String(app.displayName).toLowerCase() === wanted || String(app.id).toLowerCase() === wanted;
  assert.ok(!runningNow.some(isIt), `${launchApp} is already running: the launch check needs it closed`);
  const hit = await timedList(neu, false);
  assert.ok((hit.timing?.waitMs ?? 99) < 20, `expected a hit, waitMs=${hit.timing?.waitMs}`);
  const opened = spawn("/usr/bin/open", ["-g", "-a", String(launchApp)], { stdio: "ignore" });
  await new Promise((resolve) => opened.once("exit", resolve));
  await sleep(1500);
  const afterLaunch = await timedList(neu, false);
  run.note(`after ${launchApp} launched: Spotlight queried again (waitMs)`, afterLaunch.timing?.waitMs);
  assert.ok((afterLaunch.timing?.waitMs ?? 0) >= 20, "an app launch did not drop the cache");
  // Quit the app this check launched, by exact pid.
  const pid = (await neu.c.request("list_apps", { runningOnly: true })).apps.find(isIt)?.pid;
  if (pid) {
    process.kill(pid, "SIGTERM");
    run.note(`quit ${launchApp}`, pid);
  }
} else {
  run.note("invalidation by app launch", "not checked: needs a regular app launch (phase B, --launch-app)");
}

// 4. Age bound.
await sleep((ageSeconds + 0.5) * 1000);
const aged = await timedList(neu, false);
run.note(`after ${ageSeconds + 0.5} s: Spotlight queried again (waitMs)`, aged.timing?.waitMs);
assert.ok((aged.timing?.waitMs ?? 0) >= 20, "the age bound did not drop the cache");

await old.c.close();
await neu.c.close();
run.note("invalidation by age", true);
run.save();
process.exit(0);
