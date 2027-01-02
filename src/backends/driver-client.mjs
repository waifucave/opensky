import { spawn } from "node:child_process";
import net from "node:net";
import readline from "node:readline";
import { performance } from "node:perf_hooks";
import { SkyError } from "../errors.mjs";
import { calls, refuseStopped } from "../call-context.mjs";
import { pointerWire } from "../pointer-art.mjs";
import { signLost } from "../pill.mjs";

// Measurement hook. A client whose `onReply` is a function calls it once per reply with
// { cmd, ms, parseMs, bytes, timing }: the round trip seen here, the JSON.parse time of the
// reply line, its length in bytes, and the helper's own split (present when the helper runs with
// OPENSKY_TIMING=1). Nothing is measured while `onReply` is unset.
function parseReply(client, line) {
  if (typeof client.onReply !== "function") return { message: JSON.parse(line), parseMs: 0 };
  const started = performance.now();
  const message = JSON.parse(line);
  return { message, parseMs: performance.now() - started };
}

// Runs after the request is settled; a hook that throws is the measurement's problem, not the
// request's, so it is caught here.
function reportReply(client, pending, message, parseMs, line) {
  if (typeof client.onReply !== "function" || pending.sentAt == null) return;
  const ms = performance.now() - pending.sentAt;
  try {
    client.onReply({
      cmd: pending.cmd,
      ms,
      parseMs,
      bytes: Buffer.byteLength(line),
      timing: message.timing ?? null,
    });
  } catch {
    // Ignored on purpose.
  }
}

export class DriverClient {
  /** The owner whose sign this connection's driver has confirmed, and the newest word about it that was sent. */
  signed = null;
  sign = null;

  constructor(command, args, options = {}) {
    this.command = command;
    this.args = args;
    this.options = options;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
  }

  start() {
    if (this.child) return;
    this.child = spawn(this.command, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(this.options.env ?? {}) },
    });
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4000);
    });
    // The program itself is missing or can't be run: every waiting request hears it, and the next one tries again.
    const child = this.child;
    child.on("error", (error) => {
      const pending = this.#leftBy(child);
      if (this.child === child) { this.child = null; noSign(this); }
      for (const one of pending) one.reject(new SkyError("driver_missing", `${this.command} could not be started: ${error.message}`));
    });
    child.stdin.on("error", () => {});
    const lines = readline.createInterface({ input: this.child.stdout });
    lines.on("line", (line) => {
      let message;
      let parseMs;
      try {
        ({ message, parseMs } = parseReply(this, line));
      } catch {
        return;
      }
      // The Linux driver can outlive the child that drew its sign.
      if (message.event === "sign_lost" && this.child === child && message.owner === this.sign?.owner) {
        noSign(this);
        this.onLost?.(message.owner);
        return;
      }
      if (message.event) { this.onEvent?.(message.event, message); return; }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      signSaid(this, message);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new SkyError(message.error?.code ?? "driver_error", message.error?.message ?? "Driver failed", message.error));
      reportReply(this, pending, message, parseMs, line);
    });
    this.child.on("exit", (code) => {
      for (const pending of this.#leftBy(child)) {
        pending.reject(new SkyError("driver_exited", ACTS.has(pending.cmd) ? unfinished("OpenSky's driver ended before it answered.") : `Driver exited (${code}): ${this.stderr}`));
      }
      if (this.child !== child) return;
      this.child = null;
      noSign(this);
      this.onLost?.();
    });
  }

  /** The requests a driver that is gone leaves without an answer, no longer waited for. A driver that was let go can end after the next one has started. */
  #leftBy(child) {
    const left = [...this.pending].filter(([, one]) => one.child === child);
    for (const [id] of left) this.pending.delete(id);
    return left.map(([, one]) => one);
  }

  get connected() { return this.child !== null; }

  /** The requests without an answer yet, by id. */
  waiting() {
    return this.pending;
  }

  async request(cmd, params = {}, timeoutMs = 20000) {
    const call = calls.getStore();
    if (ACTS.has(cmd)) refuseStopped();
    refuseUnsigned(this, cmd, params);
    this.start();
    const input = this.child.stdin;
    const id = this.nextId;
    this.nextId += 1;
    if (cmd === "pill") signSent(this, id, params);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        stopTimedOut(this, input, cmd, id);
        reject(timedOut(cmd));
      }, timeoutMs);
      this.pending.set(id, {
        child: this.child,
        cmd,
        call,
        sentAt: typeof this.onReply === "function" ? performance.now() : null,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      input.write(`${JSON.stringify({ id, cmd, ...pointerWire(input, params) })}\n`);
    });
  }

  async close() {
    if (!this.child) return;
    this.child.stdin.end();
    this.child.kill();
    this.child = null;
    noSign(this);
  }
}

// Whose sign the driver on this connection has confirmed (../pill.mjs). Real input carries its owner, and goes to no other driver than that one: a fresh
// one knows of no sign, and of no Stop. Looked at in the same turn as the request is written.
function refuseUnsigned(client, cmd, params) {
  const owner = cmd === "screen_input" ? params.owner : typeof params.keys === "number" ? params.keys : null;
  if (owner != null && owner !== client.signed) throw signLost();
}
function signSent(client, id, { owner = null, number = 0 }) {
  client.sign = { id, owner, number };
  if (owner !== client.signed) client.signed = null;
}
/** The driver's answer to the newest word about the sign. */
function signSaid(client, message) {
  if (message.id === client.sign?.id) client.signed = message.ok && message.result?.applied === true ? client.sign.owner : null;
}
function noSign(client) { client.signed = null; client.sign = null; }

const ACTS = new Set(["click", "drag", "click_as_active", "drag_as_active", "scroll", "type_text", "paste_text", "press_key", "set_value", "select_text", "secondary", "screen_input", "locked_menu", "locked_app_state"]);

// The app may have taken all of an act without an answer, or a part of a long text.
const unfinished = (why) => `${why} The action may have happened, or a part of it. Look again before retrying.`;
const timedOut = (cmd) => new SkyError("driver_timeout", ACTS.has(cmd) ? unfinished("The app didn't answer in time.") : `Timed out waiting for ${cmd}`);

// The driver's deadline can precede the script's. Stop on the same connection
// without waiting for a second deadline or sending an old id to a new helper.
function stopTimedOut(client, stream, cmd, id) {
  if (!ACTS.has(cmd) || stream.destroyed || stream.writableEnded) return;
  stream.write(`${JSON.stringify({ id: client.nextId++, cmd: "stop_act", acts: [id] })}\n`);
}

/** The acts a driver still works on let go: a held key or button goes up, and the rest of a long text is not typed. */
export async function stopActs(client) {
  const call = calls.getStore();
  const acts = [...client.waiting()].filter(([, one]) => ACTS.has(one.cmd) && (!call || call === one.call)).map(([id]) => id);
  if (acts.length) await client.request("stop_act", { acts });
}

/** The pill that says who is using this computer (../pill.mjs), for a driver that draws one. */
export function pillOf(client) {
  return {
    async pointer(pointer) { return client.connected ? client.request("pointer", { pointer }) : {}; },
    // That nobody uses the screen is no reason to start a driver: one that isn't there shows nothing.
    async pill(state) { return state.owner || client.connected ? client.request("pill", state) : { applied: true }; },
    async pillCard(card) { return client.connected ? client.request("pill_card", card ? { card } : {}) : {}; },
    /** `fn(owner)` runs when the person pressed the pill's Stop, with the number of the one it named. */
    onStopPressed(fn) { client.onEvent = (event, message) => { if (event === "stop_pressed") fn(message.owner); }; },
    /** A lost driver calls `fn()`. Loss of only its drawing child calls `fn(owner)`. */
    onDriverLost(fn) { client.onLost = fn; },
  };
}

// Starts an app bundle through Launch Services. Resolves as soon as `open` is running, not
// when it exits: `open` can take longer than the caller is willing to wait, and the caller
// waits for the socket instead. The handle's `failure` is set if `open` exits non-zero, so
// the wait can stop at once.
export function launchHelperApp({ app, socketPath, dataDir, idleExit = 300 }) {
  const args = ["-g", "-j", "-n", "-a", app, "--args", "--socket", socketPath, "--idle-exit", String(idleExit)];
  if (dataDir) args.push("--data", dataDir);
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/open", args, { stdio: "ignore" });
    const handle = { failure: null };
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code !== 0) handle.failure = `open exited with ${code ?? signal}`;
    });
    child.once("spawn", () => {
      child.unref();
      resolve(handle);
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RETRY_FIRST_MS = 5;
const RETRY_MAX_MS = 50;
const RETRY_FAST_MS = 500;

// The same request/close surface as DriverClient, over a Unix socket to a helper app that
// something else (or this client, through Launch Services) started.
export class SocketClient {
  signed = null;
  sign = null;

  constructor(options) {
    this.socketPath = options.socketPath;
    this.appPath = options.appPath ?? null;
    this.dataDir = options.dataDir ?? null;
    this.idleExit = options.idleExit ?? 300;
    this.launcher = options.launcher ?? launchHelperApp;
    this.connectFn = options.connect ?? ((socketPath) => net.createConnection(socketPath));
    this.launchWaitMs = options.launchWaitMs ?? 10000;
    // Null: poll the socket every 5 ms for the first 500 ms after a launch (a warm helper
    // listens ~150 ms after `open` starts; a failed connect costs well under a millisecond),
    // then back off by half each try to 50 ms. A fixed 100 ms poll added up to 100 ms.
    this.retryMs = options.retryMs ?? null;
    this.socket = null;
    this.connecting = null;
    this.pending = new Map();
    this.nextId = 1;
  }

  connectOnce() {
    return new Promise((resolve, reject) => {
      const socket = this.connectFn(this.socketPath);
      const onError = (error) => {
        socket.destroy();
        reject(error);
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.removeListener("error", onError);
        resolve(socket);
      });
    });
  }

  async connectOrLaunch() {
    try {
      return await this.connectOnce();
    } catch (error) {
      const missing = error?.code === "ENOENT" || error?.code === "ECONNREFUSED";
      if (!missing) {
        throw new SkyError("driver_unavailable", `Cannot connect to the OpenSky helper at ${this.socketPath}: ${error?.message ?? error}`);
      }
      if (!this.appPath) {
        throw new SkyError(
          "driver_unavailable",
          `No OpenSky helper is listening at ${this.socketPath} and no helper app is configured to start. Set OPENSKY_HELPER_APP to the OpenSky Helper.app bundle (npm run build:helper), or start the helper yourself.`,
        );
      }
    }
    let launch;
    try {
      launch = await this.launcher({ app: this.appPath, socketPath: this.socketPath, dataDir: this.dataDir, idleExit: this.idleExit });
    } catch (error) {
      throw new SkyError("driver_unavailable", `The OpenSky helper did not start: could not launch ${this.appPath} (${error?.message ?? error}).`);
    }
    const deadline = Date.now() + this.launchWaitMs;
    let delay = this.retryMs ?? RETRY_FIRST_MS;
    const launchedAt = Date.now();
    for (;;) {
      try {
        return await this.connectOnce();
      } catch (error) {
        const missing = error?.code === "ENOENT" || error?.code === "ECONNREFUSED";
        if (launch?.failure) {
          throw new SkyError("driver_unavailable", `The OpenSky helper did not start: ${launch.failure} (launching ${this.appPath}).`);
        }
        if (!missing || Date.now() >= deadline) {
          throw new SkyError("driver_unavailable", `The OpenSky helper did not start: nothing listened at ${this.socketPath} within ${Math.round(this.launchWaitMs / 1000)} s of launching ${this.appPath}.`);
        }
      }
      await sleep(delay);
      if (this.retryMs == null && Date.now() - launchedAt >= RETRY_FAST_MS) delay = Math.min(RETRY_MAX_MS, Math.ceil(delay * 1.5));
    }
  }

  get connected() { return this.socket !== null; }

  /** The number of the last word about the sign on a connection that was lost: what stands on the screen isn't known until a new one says nobody. */
  unsure = null;

  ensure() {
    if (this.socket && this.unsure === null) return Promise.resolve(this.socket);
    if (!this.connecting) {
      const found = this.socket ? Promise.resolve(this.socket) : this.connectOrLaunch().then((socket) => { this.attach(socket); return socket; });
      this.connecting = found.then(async (socket) => {
        if (this.unsure !== null) {
          try {
            const said = await this.attempt("pill", { number: this.unsure + 1 }, 5000, Promise.resolve(socket));
            if (said?.applied !== true) throw signLost("What stands on the screen isn't known.");
            this.unsure = null;
          } catch (error) {
            // The helper may have accepted the clear and lost only its reply.
            // Its numbers start over on a new socket. Keep the clear pending.
            if (this.socket === socket) await this.close();
            throw error;
          }
        }
        return socket;
      }).then(
        (socket) => {
          this.connecting = null;
          return socket;
        },
        (error) => {
          this.connecting = null;
          throw error;
        },
      );
    }
    return this.connecting;
  }

  attach(socket) {
    this.socket = socket;
    const mine = new Map();
    socket.pendingOwn = mine;
    const lines = readline.createInterface({ input: socket });
    lines.on("line", (line) => {
      let message;
      let parseMs;
      try {
        ({ message, parseMs } = parseReply(this, line));
      } catch {
        return;
      }
      if (message.event) { this.onEvent?.(message.event, message); return; }
      const pending = mine.get(message.id);
      if (!pending) return;
      mine.delete(message.id);
      if (this.socket === socket) signSaid(this, message);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new SkyError(message.error?.code ?? "driver_error", message.error?.message ?? "Driver failed", message.error));
      reportReply(this, pending, message, parseMs, line);
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = null;
        if (this.sign) this.unsure = this.sign.number;
        noSign(this);
        this.onLost?.();
      }
      for (const pending of mine.values()) {
        pending.reject(new SkyError("driver_dropped", "The OpenSky helper connection dropped"));
      }
      mine.clear();
    });
  }

  attempt(cmd, params, timeoutMs, on = this.ensure()) {
    const call = calls.getStore();
    return on.then((socket) => {
      // While connecting, the action has no request id for stop_act yet.
      if (ACTS.has(cmd)) refuseStopped();
      refuseUnsigned(this, cmd, params);
      const id = this.nextId;
      this.nextId += 1;
      if (cmd === "pill") signSent(this, id, params);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.pendingOwn.delete(id);
          stopTimedOut(this, socket, cmd, id);
          reject(timedOut(cmd));
        }, timeoutMs);
        socket.pendingOwn.set(id, {
          cmd,
          call,
          sentAt: typeof this.onReply === "function" ? performance.now() : null,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        if (socket.destroyed) {
          socket.pendingOwn.delete(id);
          clearTimeout(timer);
          reject(new SkyError("driver_dropped", "The OpenSky helper connection dropped"));
          return;
        }
        socket.write(`${JSON.stringify({ id, cmd, ...pointerWire(socket, params) })}\n`);
      });
    });
  }

  /** The requests without an answer yet, by id. */
  waiting() {
    return this.socket?.pendingOwn ?? new Map();
  }

  async request(cmd, params = {}, timeoutMs = 20000) {
    try {
      return await this.attempt(cmd, params, timeoutMs);
    } catch (error) {
      if (error?.code !== "driver_dropped") throw error;
      // A sign is never shown again by itself: whose the screen is may have changed meanwhile, and nobody would take it away.
      if (cmd === "pointer" || (cmd === "pill" && params.owner)) throw error;
      // The helper may have acted before its reply was lost.
      if (ACTS.has(cmd)) throw new SkyError("driver_dropped", unfinished("The helper disconnected."));
      return this.attempt(cmd, params, timeoutMs);
    }
  }

  async close() {
    const socket = this.socket;
    this.socket = null;
    noSign(this);
    if (socket) socket.destroy();
  }
}
