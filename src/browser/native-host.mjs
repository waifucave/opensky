#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { allowedOrigins, originFromArgv } from "./host-manifest.mjs";
import {
  createFrameParser,
  createLineParser,
  encodeFrame,
  encodeFrameBytes,
  OUTBOUND_MAX,
  rpcError,
} from "./native-frame.mjs";
import { credentialPaths, defaultSocketPath, meetingPath } from "./paths.mjs";
import { processLooksLikeNode, readPeer } from "./peer.mjs";

const dev = process.env.OPENSKY_BROWSER_DEV === "1";
const socketPath = process.env.OPENSKY_BROWSER_SOCKET || defaultSocketPath({ dev });
const credentials = credentialPaths(socketPath, { dev });

let stopped = false;
let daemon = null;
let cancelWait = () => {};

function log(line) {
  process.stderr.write(`opensky-browser-host: ${line}\n`);
}

function writeFrame(value) {
  process.stdout.write(encodeFrame(value));
}

function status(daemonState, extra = {}) {
  writeFrame({ jsonrpc: "2.0", method: "host.status", params: { daemon: daemonState, ...extra } });
}

function shutdown() {
  if (stopped) return;
  stopped = true;
  cancelWait();
  const socket = daemon;
  daemon = null;
  if (socket) socket.destroy();
  setTimeout(() => process.exit(0), 30);
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    cancelWait = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

/** Longest quiet gap while the runtime socket is not listening. */
export const LISTENER_RETRY_CAP_MS = 2_500;

export function retryDelay(_current, kind) {
  const fixed = Number(process.env.OPENSKY_BROWSER_RETRY_MS ?? 0);
  if (fixed > 0) return fixed;
  if (kind === "unverified" || kind === "refused") return 30_000;
  return LISTENER_RETRY_CAP_MS;
}

async function readExpected() {
  let pid = null;
  let token = null;
  try {
    pid = Number((await readFile(credentials.pidPath, "utf8")).trim());
  } catch {
    pid = null;
  }
  try {
    token = (await readFile(credentials.tokenPath, "utf8")).trim();
  } catch {
    token = null;
  }
  return { pid, token };
}

function readOneLine(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    // The listener can disappear between connect and its first line. Once the socket
    // closes no line can arrive. Give the same answer as the deadline, immediately.
    const noLine = () => {
      cleanup();
      reject(Object.assign(new Error("no bridge.hello"), { status: "unverified" }));
    };
    const timer = setTimeout(noLine, timeoutMs);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const index = buffer.indexOf(0x0a);
      if (index < 0) {
        if (buffer.length > OUTBOUND_MAX) {
          cleanup();
          reject(Object.assign(new Error("bridge line too large"), { status: "unverified" }));
        }
        return;
      }
      const line = buffer.subarray(0, index).toString("utf8").replace(/\r$/, "");
      const rest = Buffer.from(buffer.subarray(index + 1));
      cleanup();
      resolve({ line, rest });
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", noLine);
    };
    if (socket.destroyed) return noLine();
    socket.once("close", noLine);
    socket.on("data", onData);
  });
}

async function verify(socket, hello) {
  let parsed;
  try {
    parsed = JSON.parse(hello.line);
  } catch {
    throw Object.assign(new Error("bridge.hello was not JSON"), { status: "unverified" });
  }
  if (parsed.method !== "bridge.hello") {
    throw Object.assign(new Error("first bridge message was not bridge.hello"), { status: "unverified" });
  }
  if (process.env.OPENSKY_BROWSER_HOST_TEST === "1") return;
  const expected = await readExpected();
  const params = parsed.params ?? {};
  const tokenOk = Boolean(expected.token) && params.token === expected.token;
  const pidOk = Boolean(expected.pid) && Number(params.pid) === expected.pid;
  if (!tokenOk || !pidOk) {
    throw Object.assign(new Error("bridge identity did not match opensky"), { status: "unverified" });
  }
  const peer = readPeer(socket);
  if (!peer.available) {
    log("peer credentials unavailable; accepted the runtime token");
    return;
  }
  if (peer.pid !== expected.pid || (typeof process.getuid === "function" && peer.uid !== process.getuid())) {
    throw Object.assign(new Error("socket peer is not the opensky runtime"), { status: "unverified" });
  }
  if (!(await processLooksLikeNode(peer.pid))) {
    throw Object.assign(new Error("socket peer is not a node runtime"), { status: "unverified" });
  }
}

function connect() {
  return new Promise((resolve, reject) => {
    const socket = net.connect(meetingPath(socketPath));
    const fail = (error) => {
      socket.destroy();
      reject(Object.assign(error instanceof Error ? error : new Error(String(error)), { status: "unavailable" }));
    };
    socket.once("connect", () => resolve(socket));
    socket.once("error", fail);
  });
}

async function serveDaemon() {
  const socket = await connect();
  socket.on("error", () => {});
  let hello;
  try {
    hello = await readOneLine(socket, 10_000);
    await verify(socket, hello);
  } catch (error) {
    socket.destroy();
    throw error;
  }
  // A close during the asynchronous checks has already fired. There is no
  // connection to announce and no future close event to wait for.
  if (socket.destroyed) return;
  daemon = socket;
  const relay = createLineParser((line) => {
    if (Buffer.byteLength(line) > OUTBOUND_MAX) {
      log("dropped the runtime connection because a line exceeded 1 MiB");
      socket.destroy();
      return;
    }
    process.stdout.write(encodeFrameBytes(line));
  });
  if (hello.rest.length) relay(hello.rest);
  socket.on("data", (chunk) => {
    try {
      relay(chunk);
    } catch {
      socket.destroy();
    }
  });
  status("connected");
  await new Promise((resolve) => socket.once("close", resolve));
  if (daemon === socket) daemon = null;
}

function forwardFromExtension(message, text) {
  if (!daemon) {
    if (message?.id != null && message?.method) {
      writeFrame(rpcError(message.id, {
        message: "opensky is not running",
        data: { code: "disconnected" },
      }));
    }
    return;
  }
  daemon.write(`${text}\n`);
}

async function main() {
  const origin = originFromArgv(process.argv);
  if (!origin || !allowedOrigins(dev).includes(origin)) {
    log("origin is not allowed");
    process.exit(1);
  }
  const parser = createFrameParser({
    onMessage: forwardFromExtension,
    onOversize(length) {
      log(`skipped an inbound frame of ${length} bytes`);
    },
    onError() {
      log("ignored a malformed frame");
    },
  });
  process.stdin.on("data", (chunk) => parser(chunk));
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.stdin.on("error", shutdown);
  process.stdout.on("error", shutdown);
  let delay = Number(process.env.OPENSKY_BROWSER_RETRY_MS ?? 0) || LISTENER_RETRY_CAP_MS;
  while (!stopped) {
    try {
      await serveDaemon();
      if (stopped) return;
      status("unavailable");
      delay = Number(process.env.OPENSKY_BROWSER_RETRY_MS ?? 0) || LISTENER_RETRY_CAP_MS;
    } catch (error) {
      if (stopped) return;
      const kind = error.status === "unverified" || error.status === "refused" ? error.status : "unavailable";
      status(kind);
      log(kind === "unavailable" ? `runtime unavailable (${error.code || "connect"})` : kind);
      await sleep(delay);
      delay = retryDelay(delay, kind);
    }
  }
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((error) => {
    log(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
