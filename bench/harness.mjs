// In-process MCP harness: the real MCP server (attachMcp, MOSS mode), kernel worker and cua
// dispatch, over in-memory streams, with every backend call counted and timed.
//
//   const h = await createHarness({ backend: "memory-mac" });       // phase A
//   const h = await createHarness({ backend: "helper", socket });   // phase B, real helper
//   const r = await h.js("await cua.listApps()");                   // { ms, calls, backendMs, records, result }
//
// Layer split of one MCP call (see bench/README.md):
//   total      write of the tools/call request → its response parsed
//   backendMs  time inside backend methods (for the helper: requests on the wire)
//   (a) JS     total − backendMs, plus the Node parse of helper replies
//   helper     from the helper's own `timing` when it runs with OPENSKY_TIMING=1
import { PassThrough } from "node:stream";
import { ACCESS_META } from "../src/access.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { createMacosBackend } from "../src/backends/macos.mjs";
import { HOST_MOSS } from "../src/repl/moss.mjs";
import { attachMcp } from "../src/repl/server.mjs";
import { Sky } from "../src/sky.mjs";
import { now } from "./lib.mjs";

/**
 * The memory double reports platform "linux", which skips sky's macOS branches. This one
 * reports "macos" and adds the two lookups the macOS backend has, so the requests counted
 * per call are the ones a Mac sends. `screenshotBytes` replaces the 1×1 PNG with real bytes.
 */
export function memoryMacBackend({ screenshotBytes = null } = {}) {
  const memory = createMemoryBackend();
  const backend = Object.create(memory);
  Object.assign(backend, memory);
  backend.platform = "macos";
  // Only the methods the real macOS backend has, so sky's optional calls (such as
  // `unminimize`) are counted as a Mac would send them. Building it opens no connection.
  const macMethods = new Set(Object.keys(createMacosBackend({ socket: "/nonexistent/bench.sock" })));
  const controls = new Set(["events", "setLoading", "snapshot", "configure"]);
  for (const key of Object.keys(backend)) {
    if (typeof backend[key] === "function" && !macMethods.has(key) && !controls.has(key)) delete backend[key];
  }
  backend.lookupRunning = async (query) => {
    const apps = await memory.listApps();
    const needle = String(query ?? "").toLowerCase();
    const found = apps.find((app) => app.isRunning && (app.id === query || app.path === query || String(app.displayName).toLowerCase() === needle));
    return found ? { ...found, pid: 400 } : null;
  };
  backend.appTerminated = async () => false;
  if (screenshotBytes) {
    backend.screenshot = async () => ({ bytes: screenshotBytes, width: 1920, height: 1080, fileWritten: false });
  }
  return backend;
}

/** Wraps every backend method: counts and times it. Records go to `log`. */
export function countingBackend(backend, log) {
  const wrapped = {};
  for (const key of Object.keys(backend)) {
    const value = backend[key];
    if (typeof value !== "function") {
      wrapped[key] = value;
      continue;
    }
    wrapped[key] = async (...args) => {
      const started = now();
      try {
        return await value.apply(backend, args);
      } finally {
        log.push({ name: key, ms: now() - started });
      }
    };
  }
  wrapped.platform = backend.platform;
  return wrapped;
}

export async function createHarness(options = {}) {
  const calls = [];
  const replies = [];
  const access = options.memoryAccess;
  let raw;
  if (options.backend === "helper") {
    if (access) throw new Error("The simulated host is for the memory backend only");
    raw = createMacosBackend({ socket: options.socket, app: options.app ?? null, onReply: (record) => replies.push(record) });
  } else {
    raw = memoryMacBackend({ screenshotBytes: options.screenshotBytes ?? null });
    if (options.seed) options.seed(raw);
  }
  const backend = countingBackend(raw, calls);
  const sky = new Sky(backend, { captureRoot: options.captureRoot });
  const input = new PassThrough();
  const output = new PassThrough();
  const attached = await attachMcp({ input, output, sky, host: HOST_MOSS, openBrowser: options.openBrowser, modules: options.modules, idleMs: options.idleMs });
  let buffer = "";
  const waiting = new Map();
  output.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (access && message.method === "elicitation/create") {
        access.ask(message.params._meta[ACCESS_META]).then((answer) => {
          const action = { allow: "accept", refuse: "decline", later: "cancel" }[answer];
          input.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { action } })}\n`);
        });
        continue;
      }
      const done = waiting.get(message.id);
      if (done) {
        waiting.delete(message.id);
        done(message);
      }
    }
  });
  let seq = 0;
  function request(method, params) {
    const id = ++seq;
    return new Promise((resolve) => {
      waiting.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  const capabilities = access ? { experimental: { [ACCESS_META]: { version: 1 } } } : {};
  await request("initialize", { protocolVersion: "2025-06-18", capabilities, clientInfo: { name: "bench", version: "0" } });

  async function timed(method, params) {
    calls.length = 0;
    replies.length = 0;
    const started = now();
    const message = await request(method, params);
    const ms = now() - started;
    const backendMs = calls.reduce((sum, call) => sum + call.ms, 0);
    const parseMs = replies.reduce((sum, reply) => sum + reply.parseMs, 0);
    return {
      ms,
      backendMs,
      jsMs: ms - backendMs + parseMs,
      calls: calls.map((call) => call.name),
      records: replies.slice(),
      result: message.result ?? message.error,
      isError: Boolean(message.error || message.result?.isError),
      text: (message.result?.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join(""),
      imageBytes: (message.result?.content ?? []).filter((item) => item.type === "image").reduce((sum, item) => sum + item.data.length, 0),
    };
  }

  return {
    sky,
    session: attached.session,
    backend: raw,
    js: (code, extra = {}, meta) => timed("tools/call", { name: "js", arguments: { code, ...extra }, _meta: meta }),
    reset: (meta) => timed("tools/call", { name: "js_reset", arguments: {}, _meta: meta }),
    async close() {
      await attached.shutdown();
      await raw.close?.();
    },
  };
}
