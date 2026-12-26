import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { SkyError } from "../errors.mjs";
import { OWN_BROWSER_AS_APP } from "../repl/text.mjs";
import { assertOpenskyMethod, timeoutFor } from "./cdp-policy.mjs";
import { createLineParser, OUTBOUND_MAX, rpcError, rpcRequest, rpcResult } from "./native-frame.mjs";
import { credentialPaths, defaultSocketPath, isPipePath, meetingPath } from "./paths.mjs";

export const EXTENSION_MISSING_MESSAGE = OWN_BROWSER_AS_APP;

const BACKEND = { id: "opensky", name: "opensky" };

export class ExtensionClient {
  constructor(options = {}) {
    this.dev = options.dev ?? process.env.OPENSKY_BROWSER_DEV === "1";
    this.home = options.home;
    this.socketPath = options.socketPath ?? defaultSocketPath({ dev: this.dev, home: this.home });
    this.server = null;
    this.socket = null;
    this.pending = new Map();
    this.notifications = new Set();
    this.releaseHandlers = new Set();
    this.helloHandlers = new Set();
    this.hello = null;
    this.helloWaiters = [];
    this.released = false;
    this.closing = false;
    this.nextId = 1;
    this.token = null;
    this.features = new Set();
    this.instanceId = null;
  }

  onNotification(handler) {
    this.notifications.add(handler);
    return () => this.notifications.delete(handler);
  }

  onRelease(handler) {
    this.releaseHandlers.add(handler);
    return () => this.releaseHandlers.delete(handler);
  }

  /** Called at each connection, with what the extension said of itself. */
  onHello(handler) {
    this.helloHandlers.add(handler);
    return () => this.helloHandlers.delete(handler);
  }

  async listen() {
    if (this.server?.listening) return;
    this.closing = false;
    const creds = credentialPaths(this.socketPath, { dev: this.dev, home: this.home });
    await mkdir(creds.dir, { recursive: true });
    if (!isPipePath(this.socketPath)) await chmod(creds.dir, 0o700);
    await this.#refuseIfBusy(creds.pidPath);
    this.token = randomBytes(32).toString("hex");
    await writeFile(creds.pidPath, `${process.pid}\n`, { mode: 0o600 });
    await chmod(creds.pidPath, 0o600);
    await writeFile(creds.tokenPath, this.token, { mode: 0o600 });
    await chmod(creds.tokenPath, 0o600);
    const meeting = meetingPath(this.socketPath);
    if (!isPipePath(meeting)) await rm(meeting, { force: true });
    this.server = net.createServer((socket) => this.#accept(socket));
    this.server.on("error", () => {});
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(meeting, () => resolve());
    });
    if (!isPipePath(meeting)) await chmod(meeting, 0o600);
  }

  async waitForHello(timeoutMs = 8000) {
    if (this.hello) return this.hello;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.helloWaiters = this.helloWaiters.filter((waiter) => waiter !== finish);
        reject(new SkyError("browser_extension_missing", EXTENSION_MISSING_MESSAGE));
      }, timeoutMs);
      const finish = (hello) => {
        clearTimeout(timer);
        resolve(hello);
      };
      this.helloWaiters.push(finish);
    });
  }

  async request(method, params = {}, options = {}) {
    assertOpenskyMethod(method, params);
    if (!this.socket || !this.hello || this.released) {
      throw new SkyError("browser_disconnected", "The browser extension is not connected");
    }
    const id = `d${this.nextId++}`;
    const raw = JSON.stringify(rpcRequest(id, method, params));
    if (Buffer.byteLength(raw) > OUTBOUND_MAX) {
      throw new SkyError("not_allowed", "Refusing to send a browser command over 1 MiB", { method });
    }
    const timeoutMs = options.timeoutMs ?? timeoutFor(method, params);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SkyError("timeout", `${method} timed out`, { method }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.write(`${raw}\n`);
    });
  }

  async close() {
    this.closing = true;
    const socket = this.socket;
    this.#release("closed");
    socket?.destroy();
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
    if (!isPipePath(meetingPath(this.socketPath))) await rm(this.socketPath, { force: true }).catch(() => {});
  }

  async #refuseIfBusy(pidPath) {
    let text;
    try {
      text = await readFile(pidPath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    const pid = Number(text.trim());
    if (!pid || pid === process.pid) return;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    // The number may be another program's by now: only a listener that answers is one.
    if (!(await answers(meetingPath(this.socketPath)))) return;
    throw new SkyError("browser_unavailable", `An opensky browser runtime is already listening (pid ${pid})`);
  }

  #accept(socket) {
    const previous = this.socket;
    if (previous) {
      this.socket = null;
      this.#release("replaced");
      previous.destroy();
    }
    this.socket = socket;
    this.released = false;
    this.hello = null;
    socket.on("error", () => {});
    socket.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "bridge.hello",
      params: { token: this.token, pid: process.pid },
    })}\n`);
    const parser = createLineParser((line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      this.#onMessage(message);
    });
    socket.on("data", (chunk) => {
      try {
        parser(chunk);
      } catch {
        socket.destroy();
      }
    });
    socket.on("close", () => {
      if (this.socket === socket) this.#release("closed");
    });
  }

  #onMessage(message) {
    if (message.id != null && message.method) {
      this.#onRequest(message);
      return;
    }
    if (message.id != null && (message.result !== undefined || message.error)) {
      this.#onResponse(message);
      return;
    }
    if (message.method && message.id == null) {
      for (const handler of this.notifications) {
        try {
          handler(message);
        } catch {
          // A tab listener must not drop the browser link.
        }
      }
    }
  }

  #onRequest(message) {
    if (message.method !== "hello") {
      this.#send(rpcError(message.id, {
        code: -32601,
        message: `Unknown method ${message.method}`,
        data: { code: "not_allowed" },
      }));
      return;
    }
    const params = message.params ?? {};
    if (params.protocol !== 1) {
      const newer = Number(params.protocol) > 1;
      this.#send(rpcError(message.id, {
        message: newer ? "update Winter" : "update Winter for Chrome",
        data: { code: "protocol_mismatch", expected: 1 },
      }));
      return;
    }
    this.features = new Set(params.features ?? []);
    this.instanceId = params.instanceId ?? null;
    const result = { protocol: 1, backend: { ...BACKEND } };
    this.hello = {
      ...result,
      extensionVersion: params.extensionVersion ?? null,
      browser: typeof params.browser === "string" ? params.browser.slice(0, 64) : null,
      instanceId: this.instanceId,
      features: [...this.features],
    };
    this.#send(rpcResult(message.id, result));
    const waiters = this.helloWaiters.splice(0);
    for (const waiter of waiters) waiter(this.hello);
    for (const handler of this.helloHandlers) {
      try {
        handler(this.hello);
      } catch {
        // Same rule as notification listeners.
      }
    }
  }

  #onResponse(message) {
    const pending = this.pending.get(String(message.id));
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(String(message.id));
    if (message.error) {
      pending.reject(mapRpcError(pending.method, message.error));
      return;
    }
    pending.resolve(message.result);
  }

  #send(message) {
    if (!this.socket) return;
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  #release(reason) {
    this.released = true;
    this.hello = null;
    this.socket = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new SkyError("browser_disconnected", "The browser extension disconnected", { reason }));
    }
    this.pending.clear();
    for (const handler of this.releaseHandlers) {
      try {
        handler(reason);
      } catch {
        // Same rule as notification listeners.
      }
    }
  }
}

function answers(address) {
  return new Promise((resolve) => {
    const socket = net.connect(address);
    const done = (value) => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => done(true), 1_000);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function mapRpcError(method, error) {
  const data = error.data ?? {};
  const code = data.code;
  if (code === "not_allowed") return new SkyError("not_allowed", error.message || `${method} was refused`, data);
  if (code === "disconnected") return new SkyError("browser_disconnected", error.message || "The browser extension disconnected", data);
  if (code === "tab_gone") return new SkyError("tab_closed", error.message || "The tab is gone", data);
  if (code === "attach_refused") return new SkyError("browser_unavailable", error.message || "The debugger refused to attach", data);
  if (code === "timeout") return new SkyError("timeout", error.message || `${method} timed out`, data);
  if (code === "cdp_error") return new SkyError("cdp_error", data.cdpMessage || error.message || "CDP error", data);
  return new SkyError(code || "driver_error", error.message || `${method} failed`, data);
}
