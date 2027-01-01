import { createHash } from "node:crypto";
import { calls } from "../call-context.mjs";
import { WHO_META } from "../pill.mjs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { createAccess } from "../access.mjs";
import { createDispatch } from "../cua.mjs";
import { HOST_CODEX, HOST_MOSS, guideFor, levelOfMeta, LEVEL_META, mossJsDescription } from "./moss.mjs";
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

// The text view is the concatenation of writes. MCP consumes the individual pieces instead.
function capOutput(value, pieces, limit) {
  if (limit == null || value.length <= limit) return { text: value, output: pieces };
  let shown = value.slice(0, limit);
  if (/[\uD800-\uDBFF]$/.test(shown)) shown = shown.slice(0, -1);
  const note = `\n[output truncated: ${value.length - shown.length} of ${value.length} characters omitted. Print a smaller part with nodeRepl.write(value.slice(${shown.length}, ${shown.length + limit})).]`;
  // Preserve all state reads and pictures, and the original order of the surviving writes.
  let left = shown.length, ended = false;
  const output = [];
  for (const part of pieces) {
    if (part.kind !== "write") output.push(part);
    else if (!ended) {
      const text = part.text.slice(0, left);
      left -= text.length;
      ended = left === 0;
      output.push({ ...part, text: ended ? text + note : text });
    }
  }
  return { text: shown + note, output };
}

// MOSS identifies the exact preloaded description, including the operating system, capabilities
// and level. An older host, a different guide or an unknown session gets the guide in full.
function firstGuideShown(meta, options, system) {
  const level = meta?.[LEVEL_META];
  const shown = meta?.["moss/descriptionShown"];
  const session = meta?.["moss/session"];
  if (typeof session !== "string" || !session || typeof shown !== "string") return false;
  if (!["read-only", "ask", "ask-risky", "accept-edits", "automatic"].includes(level)) return false;
  const description = forSystem(mossJsDescription(level, options.browserOnly === true, options.accessOn?.() === true,
    options.modules !== false, options.extension !== false), system);
  return createHash("sha256").update(JSON.stringify([level, description])).digest("hex") === shown;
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

// A server has exactly one listener per browser transport. Session-specific state
// (including the public tab handles) lives in that session's own dispatch.
export function browserConnections(options) {
  const opening = new Map();
  let builtin;
  let runtime;
  async function connect(name) {
    if (options.openBrowser) return options.openBrowser(name);
    if (name === "builtin") {
      const { BuiltinBrowser, BuiltinClient } = await import("../browser/builtin-client.mjs");
      const client = new BuiltinClient({
        socketPath: process.env.OPENSKY_BUILTIN_SOCKET,
        sessionOf: () => calls.getStore()?.session ?? null,
      });
      await client.listen();
      builtin = new BuiltinBrowser(client);
      return builtin;
    }
    const { setupBrowserRuntime } = await import("../browser/runtime.mjs");
    runtime ??= await setupBrowserRuntime({
      ...(options.extensionLink ? { extensionClient: options.extensionLink } : {}),
      extensionSocketPath: process.env.OPENSKY_BROWSER_SOCKET,
      extensionDev: process.env.OPENSKY_BROWSER_DEV === "1",
    });
    return runtime.agent.browsers.get(name);
  }
  return {
    open(name) {
      if (!opening.has(name)) opening.set(name, connect(name).catch((error) => { opening.delete(name); throw error; }));
      return opening.get(name);
    },
    async close() {
      await Promise.allSettled(opening.values());
      await builtin?.close().catch(() => {});
      await runtime?.agent.extensionBrowser?.close().catch(() => {});
    },
  };
}

export async function createReplSession(sky, options = {}) {
  const moduleDirs = [];
  const moss = options.host === HOST_MOSS;
  let needsDocs = true;
  let previousLevel;
  let worker = null;
  let seq = 0;
  let readyResolve = null;
  const pending = new Map();
  const touched = { sequence: [] };
  const owned = moss && !options.openBrowser ? browserConnections(options) : null;
  const owner = Symbol("runtime");
  let closed = false;
  // Each of the kernel's requests belongs to the cell that made it, also one that goes on for a while after its cell has ended:
  // a stopped cell's acts are refused (Sky.refuseStopped).
  let cell = null;
  const access = typeof options.askAccess === "function"
    ? createAccess({
      ask: options.askAccess,
      waitMs: options.accessWaitMs,
      onWait() {
        // A slow lookup from a stopped call must not open a card or hold the next call's clock.
        sky.refuseStopped();
        return calls.getStore()?.clock?.hold();
      },
    })
    : null;
  const dispatch = createDispatch(sky, {
    host: options.host ?? HOST_CODEX,
    async elicit(query) {
      if (typeof options.elicit === "function") return options.elicit(query);
      throw new Error(ELICIT_UNAVAILABLE);
    },
    access: () => (access && options.accessOn?.() !== false ? access : null),
    nextTabId: options.nextTabId,
    useApps: options.resources?.use,
    noteApp(id) { touched.sequence.push({ kind: "app", id: String(id) }); },
    noteBrowser(id) { touched.sequence.push({ kind: "browser", id: String(id) }); },
    ...(options.browserOnly === true ? { browserOnly: true } : {}),
    ...(options.extension === false && !options.extensionLink ? { extension: false } : {}),
    ...(options.extensionLink ? { extensionConnected: () => Boolean(options.extensionLink.hello) } : {}),
    hostTakes: (kind) => options.hostTakes?.(kind) === true,
    askAside: (request) => options.askAside?.(request),
    askQuestion: (request) => options.askQuestion?.(request),
    whenFree: (who) => options.whenFree?.(who),
    acted: (session, id) => options.acted?.(session, id),
    looked: (session, look) => options.looked?.(session, look),
    signs: () => options.signs?.() === true,
    claimScreen: (display) => options.claimScreen(calls.getStore(), display),
    holdKeyboard: () => options.resources?.keyboard(calls.getStore()),
    ...(moss ? { openBrowser: options.openBrowser ?? owned.open } : {}),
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
      if (!cell || cell.stopped) return;
      const own = cell;
      const run = () => dispatch.dispatch(msg.name, msg.args);
      calls.run(cell, () => options.resources ? options.resources.dispatch(sky, msg.name, msg.args, run) : run()).then(
        (value) => {
          try {
            // Return values still reach the script. Automatic output only
            // needs a place in the ordered answer, even when the script throws.
            if (own === cell && !own.stopped && value.emits?.length &&
                (msg.name === "app" || msg.name === "screen" || msg.name === "getApp")) {
              const parts = own.parts ??= new Map();
              value.emits = value.emits.map((item, index) => {
                const hostPart = msg.id + ":" + index;
                parts.set(hostPart, item.type === "image" ? item.bytes : item.text);
                return { type: item.type, mimeType: item.mimeType, hostPart };
              });
              if (msg.name === "getApp") value.value = { appId: value.value.appId };
            }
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
      if (cell?.parts) {
        for (const parts of [msg.images, msg.emits, msg.output]) {
          for (const part of parts ?? []) {
            if (part.hostPart == null) continue;
            part[part.type === "image" ? "bytes" : "text"] = cell.parts.get(part.hostPart);
            delete part.hostPart;
          }
        }
        cell.parts.clear();
      }
      pending.delete(msg.id);
      item.resolve(msg);
    }
  }

  function spawn() {
    worker = new Worker(new URL("./kernel-worker.mjs", import.meta.url), {
      execArgv: ["--experimental-vm-modules", "--disable-warning=ExperimentalWarning"],
    });
    const spawned = worker;
    const ready = new Promise((resolve, reject) => {
      readyResolve = resolve;
      const failed = (error) => {
        if (worker !== spawned) return;
        worker = null;
        readyResolve = null;
        reject(error);
        failPending(error);
      };
      spawned.on("message", (msg) => { if (worker === spawned) onMessage(msg); });
      spawned.on("error", failed);
      spawned.on("exit", () => failed(new Error("The script runtime exited. Check the current state before repeating any action.")));
    });
    worker.postMessage({ op: "init", target: sky.target, words: sky.backend?.words ?? null, dirs: [...moduleDirs], host: options.host ?? null, browserOnly: options.browserOnly === true, modules: options.modules !== false, extension: options.extension !== false });
    return ready;
  }

  await spawn();

  // Work the host would otherwise do when a turn ends: let go of held keys and put back
  // a clipboard an interrupted paste left changed. It must run before sky.resetSession(),
  // which forgets the dirty clipboard.
  async function afterCell(call) {
    if (typeof options.afterCell !== "function") return;
    try {
      await options.afterCell(call);
    } catch (error) {
      console.error(`opensky: end-of-call cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function resetKernel(session, signal) {
    if (signal?.aborted || closed) return;
    await afterCell({ session, writes: new Set() });
    if (signal?.aborted || closed) return;
    if (!worker) await spawn();
    if (signal?.aborted || closed) return;
    const id = ++seq;
    const done = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    worker.postMessage({ op: "reset", id });
    await done;
    sky.resetSession(session);
    needsDocs = true;
  }

  async function evaluate(code, evalOptions = {}) {
    if (evalOptions.meta?.[WHO_META]?.pointer === false) sky.pointer.end();
    if (evalOptions.signal?.aborted) return stoppedResult(0, evalOptions.signal);
    if (closed) throw new Error("OpenSky is closing.");
    if (!worker) {
      sky.resetSession(evalOptions.meta?.["moss/session"]);
      needsDocs = true;
      await spawn();
      if (evalOptions.signal?.aborted) return stoppedResult(0, evalOptions.signal);
    }
    const session = evalOptions.meta?.["moss/session"];
    cell = { stopped: false, owner, meta: evalOptions.meta ?? {}, session: typeof session === "string" && session ? session : null,
      get editOwner() { return options.editOwner?.(this.session); }, abort: new AbortController(), writes: new Set() };
    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      cell.stopped = true;
      cell.abort.abort();
      // A step the script didn't wait for may still hold a key or a button: it is this call's until it ends, and Stop ends it.
      const own = cell, letGo = () => { void stopActsOf(own); };
      evalOptions.signal?.addEventListener("abort", letGo, { once: true });
      if (evalOptions.signal?.aborted && !own.ended) letGo();
      try { await afterCell(cell); } finally { evalOptions.signal?.removeEventListener("abort", letGo); }
    };
    let result, left;
    try {
      result = await evaluateCell(code, evalOptions, cleanup);
    } finally {
      await cleanup();
      // Stopped after the script had come to its end: the same as while it ran.
      if (evalOptions.signal?.aborted && !cell.ended) await startOver(cell);
      left = cell.left;
      cell = null;
    }
    return evalOptions.signal?.aborted ? stoppedResult(result.durationMs, evalOptions.signal, left) : result;
  }

  /** What a stopped call leaves: nothing of its runtime, of what it had read, or of the area of the screen it kept. */
  async function startOver(own) {
    const dead = worker;
    worker = null;
    await dead?.terminate();
    sky.resetSession(own.session);
    needsDocs = true;
  }

  /** What this call had already sent lets go: a held key or button goes up. */
  async function stopActsOf(call) {
    if (!sky.acting.size) return;
    await calls.run(call, async () => { try { await sky.backend.stopActs?.(); } catch { /* the driver may have closed */ } });
  }

  /** What a call that was stopped ends with. A host that stopped it no longer waits for it; one whose person pressed the pill's Stop does, and the
   *  signal's reason is what its agent reads, with what a text field was left with (`left`). */
  function stoppedResult(durationMs, signal, left) {
    const text = (typeof signal?.reason === "string" ? signal.reason : "This call was stopped.") + (left ? ` ${left}` : "");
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
        own.ended = true;
        own.abort.abort();
        pending.delete(id);
        const dead = worker;
        worker = null;
        await Promise.all([dead?.terminate(), stopActsOf(own)]);
        await sky.actsEnded();
        await cleanup();
        sky.resetSession(own.session);
        needsDocs = true;
      };
      const stop = () => { void end().then(() => resolve({ stopped: true }), reject); };
      own.stop = stop;
      const clock = startClock(timeoutMs, async () => {
        await end();
        const osName = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : process.platform;
        const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
        const redacted = redactSource(code);
        console.error(`${timestampMicros()} ERROR opensky: js call timed out timeout_ms=${timeoutMs} redacted_source_available=true redacted_source=${JSON.stringify(redacted)} target_os=${JSON.stringify(osName)} target_arch=${JSON.stringify(arch)}`);
        resolve({ timeout: true });
      });
      own.clock = clock;
      pending.set(id, {
        resolve: (msg) => {
          clock.stop();
          evalOptions.signal?.removeEventListener("abort", stop);
          resolve(msg);
        },
        reject: (error) => { void end().then(() => reject(error), reject); },
      });
      evalOptions.signal?.addEventListener("abort", stop, { once: true });
      worker.postMessage({ op: "eval", id, code: String(code), meta: own.meta, extension: options.extension !== false, access: options.accessOn?.() === true });
    });
    const durationMs = Date.now() - started;
    if (timeout.stopped) return stoppedResult(durationMs, evalOptions.signal);
    if (timeout.timeout) {
      const text = `js execution timed out after ${timeoutMs / 1000} s. The script stopped and its JavaScript names were cleared. Check the current state before repeating any action.`;
      return {
        text,
        images: [],
        emits: [],
        output: [{ type: "text", text, kind: "write" }],
        isError: true,
        errorCode: "execution_timeout",
        intro: null,
        durationMs,
        touched: { sequence: [], apps: [], browsers: [] },
      };
    }
    const level = moss ? evalOptions.meta?.[LEVEL_META] : undefined;
    let intro = null;
    if (needsDocs || level !== previousLevel) {
      // A reset or a timed-out first call has already advanced the session sequence.
      intro = moss && id === 1 && firstGuideShown(evalOptions.meta, options, sky.backend?.words)
        ? "Use the guide in the js tool description."
        : forSystem(guideFor(options.host, { level: levelOfMeta(evalOptions.meta), browserOnly: options.browserOnly === true,
          extension: options.extension !== false, access: options.accessOn?.() === true, modules: options.modules !== false }), sky.backend?.words);
    }
    previousLevel = level;
    needsDocs = Boolean(timeout.rewrite);
    const { text, output } = capOutput(timeout.text ?? "", timeout.output ?? [], options.outputCharLimit);
    return {
      text,
      images: timeout.images ?? [],
      emits: timeout.emits ?? [],
      output,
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
    reset(session, signal) {
      const run = evalQueue.then(() => resetKernel(session, signal));
      evalQueue = run.then(() => undefined, () => undefined);
      return run;
    },
    async close() {
      sky.pointer.end();
      closed = true;
      if (cell && !cell.stopped) cell.stop?.();
      await evalQueue;
      const current = worker;
      worker = null;
      await current?.terminate();
      await owned?.close();
    },
  };
}
