// Helper start-up: Launch Services start to the first ping reply (cold and warm), a stdio
// spawn to its first reply, and the helper's own boot trace lines.
//   node bench/helper-start.mjs --app <OpenSky Helper.app> [--cold-label fresh-build] [--warm 10] [--stdio 10]
// Only `ping` with prompt:false is sent. The helper is started with --idle-exit 2 and is
// left to exit by itself; nothing is killed.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { SocketClient } from "../src/backends/driver-client.mjs";
import { createRun, flag, now, refuseIfBusy } from "./lib.mjs";

refuseIfBusy();
const argv = process.argv.slice(2);
const app = path.resolve(String(flag(argv, "app", "")));
if (!existsSync(app)) {
  console.error("--app <OpenSky Helper.app> is required");
  process.exit(2);
}
const binary = path.join(app, "Contents/MacOS/opensky-helper");
const warmN = Number(flag(argv, "warm", 10));
const stdioN = Number(flag(argv, "stdio", 10));
const coldLabel = flag(argv, "cold-label", null);
const work = path.resolve(String(flag(argv, "work", path.join(process.env.TMPDIR ?? "/tmp", "spd-start"))));
mkdirSync(work, { recursive: true });

const run = createRun("helper-start", { app, warmN, stdioN, coldLabel });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connectOnce(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once("error", (error) => { socket.destroy(); reject(error); });
    socket.once("connect", () => resolve(socket));
  });
}

async function waitGone(file, ms = 15000) {
  const deadline = now() + ms;
  while (existsSync(file)) {
    if (now() > deadline) throw new Error(`${file} still there after ${ms} ms: the helper did not idle-exit`);
    await sleep(50);
  }
}

function bootLines(text) {
  const out = {};
  for (const match of String(text).matchAll(/boot stage=(\w+) sinceExecMs=([\d.]+) sinceMainMs=([\d.]+)/g)) {
    out[match[1]] = { sinceExecMs: Number(match[2]), sinceMainMs: Number(match[3]) };
  }
  return out;
}

// One Launch Services start. `retryMs` is the connect poll; the product's SocketClient uses 100.
async function launchOnce(index, retryMs) {
  const socketPath = path.join(work, `s${index}.sock`);
  const traceFile = path.join(work, `boot${index}.txt`);
  rmSync(traceFile, { force: true });
  await waitGone(socketPath);
  const client = new SocketClient({
    socketPath,
    appPath: app,
    idleExit: 2,
    retryMs,
    launchWaitMs: 15000,
    launcher: ({ app: bundle, socketPath: sock, idleExit }) => new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/open", [
        "-g", "-j", "-n", "-a", bundle,
        "--env", `OPENSKY_TRACE_FILE=${traceFile}`,
        "--args", "--socket", sock, "--idle-exit", String(idleExit), "--data", work,
      ], { stdio: "ignore" });
      const handle = { failure: null };
      child.once("error", reject);
      child.once("exit", (code) => { if (code !== 0) handle.failure = `open exited ${code}`; });
      child.once("spawn", () => resolve(handle));
    }),
  });
  const started = now();
  await client.request("ping", { prompt: false }, 15000);
  const firstReply = now() - started;
  const second = now();
  await client.request("ping", { prompt: false }, 15000);
  const secondPing = now() - second;
  await client.close();
  await sleep(100);
  const boot = existsSync(traceFile) ? bootLines(readFileSync(traceFile, "utf8")) : {};
  await waitGone(socketPath);
  return { firstReply, secondPing, boot };
}

async function stdioOnce() {
  return new Promise((resolve, reject) => {
    const started = now();
    const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, OPENSKY_TRACE: "1" } });
    let stderr = "";
    let lineAt = null;
    let stdout = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (lineAt == null && stderr.includes("opensky driver build=")) lineAt = now() - started;
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("\n")) {
        const firstReply = now() - started;
        child.stdin.end();
        child.once("exit", () => resolve({ firstReply, startupLine: lineAt, boot: bootLines(stderr) }));
      }
    });
    child.once("error", reject);
    child.stdin.write(`${JSON.stringify({ id: 1, cmd: "ping", prompt: false })}\n`);
  });
}

// Cold: the first Launch Services start of a bundle that was just built.
if (coldLabel) {
  const cold = await launchOnce(0, 2);
  run.row(`ls cold (${coldLabel}) start→first ping reply, poll 2ms`, [cold.firstReply], { boot: cold.boot });
  run.note("ls cold boot trace", cold.boot);
}

// null: the product's own poll (no retryMs given).
for (const retryMs of [null, 2, 100]) {
  const pollLabel = retryMs == null ? "product default" : `${retryMs}ms`;
  const first = [];
  const pings = [];
  const exec = [];
  const main = [];
  for (let i = 0; i < warmN; i += 1) {
    const result = await launchOnce(1 + i, retryMs);
    first.push(result.firstReply);
    pings.push(result.secondPing);
    if (result.boot.ready) {
      exec.push(result.boot.ready.sinceExecMs);
      main.push(result.boot.ready.sinceMainMs);
    }
  }
  run.row(`ls warm start→first ping reply, poll ${pollLabel}`, first);
  run.row(`ls warm second ping, poll ${pollLabel}`, pings);
  if (exec.length) {
    run.row(`ls warm helper exec→ready (boot trace), poll ${pollLabel}`, exec);
    run.row(`ls warm helper main→ready (boot trace), poll ${pollLabel}`, main);
  }
}

const stdioFirst = [];
const stdioLine = [];
const stdioExec = [];
const stdioPreMain = [];
for (let i = 0; i < stdioN; i += 1) {
  const result = await stdioOnce();
  stdioFirst.push(result.firstReply);
  if (result.startupLine != null) stdioLine.push(result.startupLine);
  if (result.boot.ready) {
    stdioExec.push(result.boot.ready.sinceExecMs);
    stdioPreMain.push(result.boot.ready.sinceExecMs - result.boot.ready.sinceMainMs);
  }
}
run.row("stdio spawn→first ping reply", stdioFirst);
run.row("stdio spawn→startup line on stderr", stdioLine);
if (stdioExec.length) {
  run.row("stdio helper exec→ready (boot trace)", stdioExec);
  run.row("stdio helper exec→first statement (dyld + frameworks)", stdioPreMain);
}
run.save();
