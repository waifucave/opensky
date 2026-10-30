import { homedir, tmpdir } from "node:os";
import repl from "node:repl";
import { PassThrough } from "node:stream";
import { inspect } from "node:util";

const PROMPT = "\n__OPENSKY_READY__\n";
const DEFAULT_LIMIT = 100_000;
const DEFAULT_TIMEOUT_MS = 30_000;

function formatValue(value) {
  if (value === undefined) return "";
  return inspect(value, { colors: false, depth: 6, maxArrayLength: 100, maxStringLength: 20_000 });
}

/** Drop Node-internal frames. Keep the message and the cell line that failed. */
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

export async function createReplSession(sky, options = {}) {
  const limit = options.outputCharLimit ?? DEFAULT_LIMIT;
  const input = new PassThrough();
  const output = new PassThrough();
  let buffer = "";
  output.on("data", (chunk) => {
    buffer += chunk.toString();
  });
  const images = [];
  const writes = [];
  const nodeRepl = {
    get cwd() {
      return process.cwd();
    },
    get homeDir() {
      return homedir();
    },
    get tmpDir() {
      return tmpdir();
    },
    get env() {
      return process.env;
    },
    write(text) {
      writes.push(String(text));
    },
    emitImage(image) {
      images.push({
        bytes: image.bytes,
        mimeType: image.mimeType ?? "image/png",
      });
    },
  };
  const server = repl.start({
    prompt: PROMPT,
    input,
    output,
    terminal: false,
    useGlobal: false,
    ignoreUndefined: true,
    preview: false,
  });
  globalThis.__openskySky = sky;
  server.context.sky = sky;
  server.context.nodeRepl = nodeRepl;
  globalThis.__openskyModuleDirs = globalThis.__openskyModuleDirs ?? [];
  if (!buffer.includes("__OPENSKY_READY__")) await new Promise((resolve) => setTimeout(resolve, 0));

  function bindContext() {
    server.context.sky = sky;
    server.context.nodeRepl = nodeRepl;
    globalThis.__openskySky = sky;
  }

  let evalQueue = Promise.resolve();

  async function evaluate(code, evalOptions = {}) {
    const localWrites = [];
    const localImages = [];
    const previousWrite = nodeRepl.write.bind(nodeRepl);
    const previousImage = nodeRepl.emitImage.bind(nodeRepl);
    nodeRepl.write = (text) => {
      localWrites.push(String(text));
    };
    nodeRepl.emitImage = (image) => {
      localImages.push({
        bytes: image.bytes,
        mimeType: image.mimeType ?? "image/png",
      });
    };
    writes.length = 0;
    images.length = 0;
    try {
      const timeoutMs = evalOptions.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const from = buffer.length;
      const outcome = await new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          output.off("data", onData);
          resolve(value);
        };
        const timer = setTimeout(() => finish({ timeout: true }), timeoutMs);
        const onData = () => {
          const chunk = buffer.slice(from);
          if (!chunk.includes("Uncaught")) return;
          if (!chunk.includes("__OPENSKY_READY__") && !chunk.endsWith("> ")) return;
          const errorText = chunk.split("__OPENSKY_READY__")[0].replace(/>\s*$/g, "").trim();
          finish({ errorText });
        };
        output.on("data", onData);
        server.eval(String(code), server.context, "opensky-cell.js", (error, value) => {
          output.off("data", onData);
          if (error) {
            const detail = error instanceof Error ? error.stack || error.message : String(error);
            finish({ errorText: trimCellError(detail.startsWith("Uncaught") ? detail : `Uncaught ${detail}`) });
            return;
          }
          finish({ value });
        });
      });
      if (outcome.timeout) throw new Error("REPL timed out");
      const printed = outcome.errorText
        ? trimCellError(outcome.errorText)
        : formatValue(outcome.value);
      const combined = [...localWrites, printed].filter((part) => part != null && part !== "").join("\n");
      const truncated = combined.length > limit;
      const text = truncated
        ? `${combined.slice(0, limit)}\n[output truncated at ${limit} characters]`
        : combined;
      const isError = outcome.errorText != null || /^(Uncaught|Thrown:)/m.test(text);
      return { text, images: localImages, isError, truncated };
    } finally {
      nodeRepl.write = previousWrite;
      nodeRepl.emitImage = previousImage;
    }
  }

  return {
    sky,
    /**
     * Cells run one at a time. Each cell keeps its own write buffer, so
     * back-to-back js calls cannot mix nodeRepl.write output.
     */
    eval(code, evalOptions = {}) {
      const run = evalQueue.then(() => evaluate(code, evalOptions));
      evalQueue = run.then(() => undefined, () => undefined);
      return run;
    },
    addModuleDir(dir) {
      globalThis.__openskyModuleDirs.push(dir);
      return [...globalThis.__openskyModuleDirs];
    },
    reset() {
      server.resetContext();
      bindContext();
      sky.resetSession();
    },
    close() {
      server.close();
      input.end();
    },
  };
}
