// Helper round trip: ping (prompt:false) over the socket and over stdio, and list_apps as sky
// sends it (runningOnly:false) and as doctor-style callers send it (runningOnly:true).
//   node bench/helper-rtt.mjs --app <OpenSky Helper.app> [--ping 300] [--list 50] [--label base]
// With an instrumented helper the replies carry its own timing (OPENSKY_TIMING=1), and each
// row is also split into Node parse, transport and the helper's own time.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { DriverClient, SocketClient } from "../src/backends/driver-client.mjs";
import { createRun, flag, helperSplit, now, refuseIfBusy } from "./lib.mjs";

refuseIfBusy();
const argv = process.argv.slice(2);
const app = path.resolve(String(flag(argv, "app", "")));
if (!existsSync(app)) {
  console.error("--app <OpenSky Helper.app> is required");
  process.exit(2);
}
const label = String(flag(argv, "label", path.basename(path.dirname(app))));
const pingN = Number(flag(argv, "ping", 300));
const listN = Number(flag(argv, "list", 50));
const work = path.resolve(String(flag(argv, "work", path.join(process.env.TMPDIR ?? "/tmp", "spd-rtt"))));
mkdirSync(work, { recursive: true });
const run = createRun("helper-rtt", { app, label, pingN, listN });

function splitRows(prefix, records) {
  if (!records.length || !records.every((record) => record.timing)) return;
  const per = (fn) => records.map(fn);
  run.row(`${prefix} · helper receive→send`, per((r) => (r.timing.sentUptime - r.timing.receivedUptime) * 1000));
  run.row(`${prefix} · transport (round trip − helper)`, per((r) => r.ms - (r.timing.sentUptime - r.timing.receivedUptime) * 1000));
  run.row(`${prefix} · Node JSON.parse of the reply`, per((r) => r.parseMs));
  run.row(`${prefix} · helper handle (b+c)`, per((r) => r.timing.handleMs));
  run.row(`${prefix} · helper JSON serialize`, per((r) => r.timing.serMs));
  run.row(`${prefix} · helper wait (c)`, per((r) => r.timing.waitMs));
  const split = helperSplit(records);
  run.note(`${prefix} · split totals`, split);
}

async function measure(client, prefix) {
  const records = [];
  client.onReply = (record) => records.push(record);
  // One untimed request so the connection or child is up.
  await client.request("ping", { prompt: false });
  records.length = 0;
  const pings = [];
  for (let i = 0; i < pingN; i += 1) {
    const started = now();
    await client.request("ping", { prompt: false });
    pings.push(now() - started);
  }
  run.row(`${prefix} ping prompt:false`, pings);
  splitRows(`${prefix} ping`, records.splice(0));
  for (const runningOnly of [false, true]) {
    const lists = [];
    for (let i = 0; i < listN; i += 1) {
      const started = now();
      const result = await client.request("list_apps", { runningOnly }, 20000);
      lists.push(now() - started);
      if (i === 0) run.note(`${prefix} list_apps runningOnly:${runningOnly} apps`, result.apps.length);
    }
    run.row(`${prefix} list_apps runningOnly:${runningOnly}`, lists);
    splitRows(`${prefix} list_apps runningOnly:${runningOnly}`, records.splice(0));
  }
  client.onReply = null;
}

// Socket: started through Launch Services, OPENSKY_TIMING passed with open --env.
const socketPath = path.join(work, `${label}.sock`);
rmSync(socketPath, { force: true });
const socketClient = new SocketClient({
  socketPath,
  appPath: app,
  idleExit: 3,
  retryMs: 5,
  launcher: (options) => launchWithEnv(options),
});
await measure(socketClient, `${label} socket`);
await socketClient.close();

// Stdio: the helper binary as a child of this process.
const stdioClient = new DriverClient(path.join(app, "Contents/MacOS/opensky-helper"), [], { env: { OPENSKY_TIMING: "1" } });
await measure(stdioClient, `${label} stdio`);
await stdioClient.close();
run.save();

function launchWithEnv({ app: bundle, socketPath: sock, idleExit }) {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/open", [
      "-g", "-j", "-n", "-a", bundle, "--env", "OPENSKY_TIMING=1",
      "--args", "--socket", sock, "--idle-exit", String(idleExit), "--data", work,
    ], { stdio: "ignore" });
    const handle = { failure: null };
    child.once("error", reject);
    child.once("exit", (code) => { if (code !== 0) handle.failure = `open exited ${code}`; });
    child.once("spawn", () => resolve(handle));
  });
}

