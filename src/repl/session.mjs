import { stat } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { createDispatch } from "../cua.mjs";
import { kernelIntro } from "./docs.mjs";
import { HOST_MOSS, mossGuide } from "./moss.mjs";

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

function policyBody(value) {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(policyBody).filter(Boolean).join("\n\n");
  if (value && typeof value === "object") {
    if (typeof value.content === "string") return value.content.trim();
    if (typeof value.text === "string") return value.text.trim();
    return Object.keys(value).map((key) => policyBody(value[key])).filter(Boolean).join("\n\n");
  }
  return "";
}

function withPolicies(intro, meta) {
  const extra = policyBody(meta?.["openai/confirmation_policies"]);
  return extra ? `${intro}\n\n${extra}` : intro;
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
  const dispatch = createDispatch(sky, {
    host: options.host,
    async elicit(query) {
      if (typeof options.elicit === "function") return options.elicit(query);
      throw new Error(ELICIT_UNAVAILABLE);
    },
    noteApp(id) { touched.sequence.push({ kind: "app", id: String(id) }); },
    noteBrowser(id) { touched.sequence.push({ kind: "browser", id: String(id) }); },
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
      dispatch.dispatch(msg.name, msg.args).then(
        (value) => {
          try {
            worker?.postMessage({ op: "host-result", id: msg.id, ok: true, value });
          } catch {
            // The worker may already have been reset after a timeout.
          }
        },
        (error) => {
          try {
            worker?.postMessage({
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
    worker.postMessage({ op: "init", target: sky.target, dirs: [...moduleDirs], host: options.host ?? null });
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

  async function resetKernel() {
    await afterCell();
    const id = ++seq;
    const done = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    worker.postMessage({ op: "reset", id });
    await done;
    sky.resetSession();
    needsDocs = true;
  }

  async function evaluate(code, evalOptions = {}) {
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
    }
  }

  async function evaluateCell(code, evalOptions, cleanup) {
    sky.resetCaptureOrdinal?.();
    const id = ++seq;
    const timeoutMs = evalOptions.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    touched.sequence.length = 0;
    const started = Date.now();
    const timeout = await new Promise((resolve, reject) => {
      const timer = setTimeout(async () => {
        pending.delete(id);
        const dead = worker;
        worker = null;
        await dead?.terminate();
        ready = spawn();
        await ready;
        await cleanup();
        sky.resetSession();
        needsDocs = true;
        const osName = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : process.platform;
        const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
        const redacted = redactSource(code);
        console.error(`${timestampMicros()} ERROR node_repl::diagnostics: node_repl js execution timed out timeout_ms=${timeoutMs} redacted_source_available=true redacted_source=${JSON.stringify(redacted)} target_os=${JSON.stringify(osName)} target_arch=${JSON.stringify(arch)}`);
        resolve({ timeout: true });
      }, timeoutMs);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      worker.postMessage({ op: "eval", id, code: String(code), meta: evalOptions.meta ?? {} });
    });
    const durationMs = Date.now() - started;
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
    const intro = needsDocs ? (moss ? mossGuide() : withPolicies(kernelIntro(), evalOptions.meta)) : null;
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
    reset() {
      const run = evalQueue.then(() => resetKernel());
      evalQueue = run.then(() => undefined, () => undefined);
      return run;
    },
    async close() {
      const current = worker;
      worker = null;
      await current?.terminate();
    },
  };
}
