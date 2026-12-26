import { AsyncLocalStorage } from "node:async_hooks";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { createAccess } from "../access.mjs";
import { createDispatch } from "../cua.mjs";
import { HOST_MOSS, guideFor, levelOfMeta } from "./moss.mjs";
import { forSystem } from "./text.mjs";

const DEFAULT_TIMEOUT_MS = 30_000;
const TOKEN_LIMIT = 25_000;
const ELICIT_UNAVAILABLE = "nodeRepl.createElicitation is unavailable because the MCP client does not support form elicitation";

/** Drop Node-internal frames. Kept for callers that still trim a stack. */
export function trimCellError(text) {
  const lines = String(text ?? "").split("\n");
  const kept = [];
  for (const line of lines) {
    if (/^\s+at /.test(line)) {
      if (/opensky-cell\.js/.test(line)) kept.push(line);
      continue;
    }
    if (/node:internal|node:vm|node:repl|node:domain|file:\/\//.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

const REDACT_KEYWORDS = new Set("await async new return const let var function if else for while do switch case break continue try catch finally throw typeof instanceof in of class extends super this yield import export from default delete void true false null undefined".split(" "));

function bindingNames(text) {
  const names = [];
  if (!text) return names;
  for (const part of text.split(",")) {
    const cleaned = part.trim().replace(/^\.\.\./, "").replace(/=[\s\S]*$/, "").trim();
    for (const match of cleaned.matchAll(/[A-Za-z_$][\w$]*/g)) names.push(match[0]);
  }
  return names;
}

/** Rename local bindings only. Globals, member names, and whitespace stay. */
export function redactSource(code) {
  const stripped = String(code).replace(/(['"`])(?:\\.|(?!\1)[\s\S])*?\1/g, "$1$1");
  const locals = new Set();
  const add = (name) => {
    if (name && !REDACT_KEYWORDS.has(name)) locals.add(name);
  };
  for (const match of stripped.matchAll(/\b(?:const|let|var)\s+(\{[^}]*\}|\[[^\]]*\]|[A-Za-z_$][\w$]*)/g)) {
    for (const name of bindingNames(match[1])) add(name);
  }
  for (const match of stripped.matchAll(/\bfunction\b\s*([A-Za-z_$][\w$]*)?\s*\(([^)]*)\)/g)) {
    add(match[1]);
    for (const name of bindingNames(match[2])) add(name);
  }
  for (const match of stripped.matchAll(/\(([^)]*)\)\s*=>/g)) {
    for (const name of bindingNames(match[1])) add(name);
  }
  for (const match of stripped.matchAll(/(?:^|[^.\w$])([A-Za-z_$][\w$]*)\s*=>/g)) add(match[1]);
  for (const match of stripped.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g)) add(match[1]);
  for (const match of stripped.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)/g)) add(match[1]);
  const names = new Map();
  return stripped.replace(/[A-Za-z_$][\w$]*/g, (name) => {
    if (!locals.has(name)) return name;
    if (!names.has(name)) names.set(name, `id${names.size}`);
    return names.get(name);
  });
}

function timestampMicros(date = new Date()) {
  const extra = String(Number(process.hrtime.bigint() % 1000n)).padStart(3, "0");
  return date.toISOString().replace(/(\.\d{3})Z$/, `$1${extra}Z`);
}

function capOutput(text, { charLimit } = {}) {
  const value = String(text ?? "");
  if (charLimit != null && value.length > charLimit) {
    return `${value.slice(0, charLimit)}\n[output truncated at ${charLimit} characters]`;
  }
  return value;
}

/** A timer that can be held: `hold()` stops it and returns the call that lets it run on. */
export function startClock(ms, fire) {
  let left = ms;
  let since = Date.now();
  let holds = 0;
  let over = false;
  let timer = setTimeout(run, left);
  function run() {
    over = true;
    fire();
  }
  return {
    hold() {
      if (over) return () => {};
      if (holds === 0) {
        clearTimeout(timer);
        left = Math.max(1, left - (Date.now() - since));
      }
      holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        if (over || holds > 0) return;
        since = Date.now();
        timer = setTimeout(run, left);
      };
    },
    stop() {
      over = true;
      clearTimeout(timer);
    },
  };
}

export async function createReplSession(sky, options = {}) {
  const moduleDirs = [];
  const moss = options.host === HOST_MOSS;
  let needsDocs = true;
  let worker = null;
  let seq = 0;
  let readyResolve = null;
  const pending = new Map();
  const touched = { sequence: [] };
  // MOSS mode's browser attach: the browser runtime's one extension browser, created lazily on first use
  // (connecting waits for the extension, which a plain list must not pay for). An injected
  // `options.openBrowser` replaces it in tests; the owned runtime's browser is closed with the session.
  let ownedBrowserRuntime = null;
  let ownedBuiltinBrowser = null;
  async function defaultOpenBrowser(name) {
    if (name === "builtin") {
      if (!ownedBuiltinBrowser) {
        const { BuiltinBrowser, BuiltinClient } = await import("../browser/builtin-client.mjs");
        const client = new BuiltinClient({
          socketPath: process.env.OPENSKY_BUILTIN_SOCKET,
          sessionOf: () => {
            const meta = sky.currentCallMeta;
            const value = meta && typeof meta === "object" ? meta["moss/session"] : undefined;
            return typeof value === "string" && value ? value : null;
          },
        });
        await client.listen();
        ownedBuiltinBrowser = new BuiltinBrowser(client);
      }
      return ownedBuiltinBrowser;
    }
    ownedBrowserRuntime ??= (await import("../browser/runtime.mjs")).setupBrowserRuntime({
      ...(options.extensionLink ? { extensionClient: options.extensionLink } : {}),
      extensionSocketPath: process.env.OPENSKY_BROWSER_SOCKET,
      extensionDev: process.env.OPENSKY_BROWSER_DEV === "1",
    });
    const { agent } = await ownedBrowserRuntime;
    return agent.browsers.get(name);
  }
  // The running cell's clock. It stands still while the person reads a card, so an answer that takes a minute
  // does not end the cell and reset the runtime.
  let cellClock = null;
  // Each of the kernel's requests belongs to the cell that made it, also one that goes on for a while after its cell has ended:
  // a stopped cell's acts are refused (Sky.refuseStopped).
  const cells = new AsyncLocalStorage();
  let cell = null;
  sky.stopped = () => cells.getStore()?.stopped === true;
  const access = typeof options.askAccess === "function"
    ? createAccess({ ask: options.askAccess, waitMs: options.accessWaitMs, onWait: () => cellClock?.hold() })
    : null;
  const dispatch = createDispatch(sky, {
    host: options.host,
    async elicit(query) {
      if (typeof options.elicit === "function") return options.elicit(query);
      throw new Error(ELICIT_UNAVAILABLE);
    },
    access: () => (access && options.accessOn?.() !== false ? access : null),
    noteApp(id) { touched.sequence.push({ kind: "app", id: String(id) }); },
    noteBrowser(id) { touched.sequence.push({ kind: "browser", id: String(id) }); },
    ...(options.browserOnly === true ? { browserOnly: true } : {}),
    ...(options.extension === false && !options.extensionLink ? { extension: false } : {}),
    ...(options.extensionLink ? { extensionConnected: () => Boolean(options.extensionLink.hello) } : {}),
    hostTakes: (kind) => options.hostTakes?.(kind) === true,
    askAside: (request) => options.askAside?.(request),
    whenFree: (who) => options.whenFree?.(who),
    acted: (session, id) => options.acted?.(session, id),
    usesScreen: (session, display) => options.usesScreen?.(session, display),
    ...(moss ? { openBrowser: options.openBrowser ?? defaultOpenBrowser } : {}),
  });

  function failPending(error) {
    for (const [id, item] of pending) {
      pending.delete(id);
      item.reject(error);
    }
  }

  function onMessage(msg) {
    if (msg.op === "ready") {
      readyResolve?.();
      readyResolve = null;
      return;
    }
    if (msg.op === "host") {
      // An answer goes to the kernel that asked: a new one counts its questions from the beginning.
      const asked = worker;
      const answer = (reply) => { if (asked === worker) worker?.postMessage(reply); };
      cells.run(cell, () => dispatch.dispatch(msg.name, msg.args)).then(
        (value) => {
          try {
            answer({ op: "host-result", id: msg.id, ok: true, value });
          } catch {
            // The worker may already have been reset after a timeout.
          }
        },
        (error) => {
          try {
            answer({
              op: "host-result",
              id: msg.id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          } catch {
            // The worker may already have been reset after a timeout.
          }
        },
      );
      return;
    }
    if (msg.op === "result" || msg.op === "reset-done") {
      const item = pending.get(msg.id);
      if (!item) return;
      pending.delete(msg.id);
      item.resolve(msg);
    }
  }

  function spawn() {
    worker = new Worker(new URL("./kernel-worker.mjs", import.meta.url), {
      execArgv: ["--experimental-vm-modules", "--disable-warning=ExperimentalWarning"],
    });
    worker.on("message", onMessage);
    worker.on("error", (error) => failPending(error));
    const ready = new Promise((resolve) => {
      readyResolve = resolve;
    });
    worker.postMessage({ op: "init", target: sky.target, words: sky.backend?.words ?? null, dirs: [...moduleDirs], host: options.host ?? null, browserOnly: options.browserOnly === true, modules: options.modules !== false, extension: options.extension !== false });
    return ready;
  }

  let ready = spawn();
  await ready;

  // Work the host would otherwise do when a turn ends: let go of held keys and put back
  // a clipboard an interrupted paste left changed. It must run before sky.resetSession(),
  // which forgets the dirty clipboard.
  async function afterCell() {
    if (typeof options.afterCell !== "function") return;
    try {
      await options.afterCell();
    } catch (error) {
      console.error(`opensky: end-of-call cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function resetKernel(session) {
    await afterCell();
    const id = ++seq;
    const done = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    worker.postMessage({ op: "reset", id });
    await done;
    sky.resetSession(session);
    needsDocs = true;
  }

  async function evaluate(code, evalOptions = {}) {
    if (evalOptions.signal?.aborted) return stoppedResult(0, evalOptions.signal);
    cell = { stopped: false };
    if (evalOptions.meta) sky.currentCallMeta = evalOptions.meta;
    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      await afterCell();
    };
    try {
      return await evaluateCell(code, evalOptions, cleanup);
    } finally {
      await cleanup();
      sky.currentCallMeta = null;
    }
  }

  /** What a call that was stopped ends with. A host that stopped it no longer waits for it; one whose person pressed the pill's Stop does, and the
   *  signal's reason is what its agent reads. */
  function stoppedResult(durationMs, signal) {
    const text = typeof signal?.reason === "string" ? signal.reason : "This call was stopped.";
    return { text, images: [], emits: [], output: [{ type: "text", text, kind: "write" }], isError: true, errorCode: "stopped", intro: null, durationMs, touched: { sequence: [], apps: [], browsers: [] } };
  }

  async function evaluateCell(code, evalOptions, cleanup) {
    sky.resetCaptureOrdinal?.();
    const id = ++seq;
    const timeoutMs = evalOptions.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    touched.sequence.length = 0;
    const started = Date.now();
    const timeout = await new Promise((resolve, reject) => {
      const own = cell;
      // Ends the script wherever it stands, its own waits and loops too. What it had already sent is let go of (a held key or button) and
      // ends before the keys are released; a next step of the same request is refused.
      const end = async () => {
        clock.stop();
        evalOptions.signal?.removeEventListener("abort", stop);
        own.stopped = true;
        pending.delete(id);
        const dead = worker;
        worker = null;
        await Promise.all([dead?.terminate(), Promise.resolve(sky.backend.stopActs?.()).catch(() => {})]);
        await sky.actsEnded();
        await cleanup();
        ready = spawn();
        await ready;
        sky.resetSession();
        needsDocs = true;
      };
      const stop = () => { void end().then(() => resolve({ stopped: true }), reject); };
      const clock = startClock(timeoutMs, async () => {
        await end();
        const osName = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : process.platform;
        const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
        const redacted = redactSource(code);
        console.error(`${timestampMicros()} ERROR opensky: js call timed out timeout_ms=${timeoutMs} redacted_source_available=true redacted_source=${JSON.stringify(redacted)} target_os=${JSON.stringify(osName)} target_arch=${JSON.stringify(arch)}`);
        resolve({ timeout: true });
      });
      cellClock = clock;
      pending.set(id, {
        resolve: (msg) => {
          clock.stop();
          evalOptions.signal?.removeEventListener("abort", stop);
          resolve(msg);
        },
        reject: (error) => {
          clock.stop();
          evalOptions.signal?.removeEventListener("abort", stop);
          reject(error);
        },
      });
      evalOptions.signal?.addEventListener("abort", stop, { once: true });
      worker.postMessage({ op: "eval", id, code: String(code), meta: evalOptions.meta ?? {}, extension: options.extension !== false });
    });
    const durationMs = Date.now() - started;
    if (timeout.stopped) return stoppedResult(durationMs, evalOptions.signal);
    if (timeout.timeout) {
      return {
        text: "js execution timed out; kernel reset, rerun your request",
        images: [],
        emits: [],
        output: [{ type: "text", text: "js execution timed out; kernel reset, rerun your request", kind: "write" }],
        isError: true,
        errorCode: "execution_timeout",
        intro: null,
        durationMs,
        touched: { sequence: [], apps: [], browsers: [] },
      };
    }
    const intro = needsDocs ? forSystem(guideFor(options.host, { level: levelOfMeta(evalOptions.meta), browserOnly: options.browserOnly === true, extension: options.extension !== false, access: options.accessOn?.() === true, modules: options.modules !== false }), sky.backend?.words) : null;
    needsDocs = Boolean(timeout.rewrite);
    const text = capOutput(timeout.text ?? "", {
      charLimit: options.outputCharLimit,
      tokenLimit: options.tokenLimit ?? TOKEN_LIMIT,
    });
    return {
      text,
      images: timeout.images ?? [],
      emits: timeout.emits ?? [],
      output: timeout.output ?? [],
      isError: Boolean(timeout.isError),
        errorCode: timeout.isError ? (timeout.errorKind === "syntax_error" ? "unknown" : "unknown") : null,
        errorKind: timeout.errorKind ?? (timeout.isError ? "unknown" : null),
        invalidApp: Boolean(timeout.invalidApp),
      intro,
      durationMs,
      touched: {
        sequence: touched.sequence.map((item) => ({ ...item })),
        apps: touched.sequence.filter((item) => item.kind === "app").map((item) => item.id),
        browsers: touched.sequence.filter((item) => item.kind === "browser").map((item) => item.id),
      },
    };
  }

  let evalQueue = Promise.resolve();

  return {
    sky,
    tokenLimit: TOKEN_LIMIT,
    eval(code, evalOptions = {}) {
      const run = evalQueue.then(() => evaluate(code, evalOptions));
      evalQueue = run.then(() => undefined, () => undefined);
      return run;
    },
    async addModuleDir(dir) {
      const resolved = path.resolve(String(dir ?? ""));
      let directory = false;
      try {
        directory = (await stat(resolved)).isDirectory();
      } catch {
        directory = false;
      }
      if (path.basename(resolved) !== "node_modules" || !directory) {
        const error = new Error("js_add_node_module_dir: path must name a node_modules directory");
        error.rpcCode = -32602;
        throw error;
      }
      moduleDirs.push(resolved);
      worker.postMessage({ op: "dirs", dirs: [...moduleDirs] });
      return [...moduleDirs];
    },
    reset(session) {
      const run = evalQueue.then(() => resetKernel(session));
      evalQueue = run.then(() => undefined, () => undefined);
      return run;
    },
    async close() {
      const current = worker;
      worker = null;
      await current?.terminate();
      if (ownedBrowserRuntime) {
        try {
          const { agent } = await ownedBrowserRuntime;
          await agent.extensionBrowser?.close?.();
        } catch { /* the session is closing either way */ }
        ownedBrowserRuntime = null;
      }
      if (ownedBuiltinBrowser) {
        try { await ownedBuiltinBrowser.close(); } catch { /* the session is closing either way */ }
        ownedBuiltinBrowser = null;
      }
    },
  };
}
