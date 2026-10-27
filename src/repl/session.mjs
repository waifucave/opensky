import repl from "node:repl";
import { PassThrough } from "node:stream";

const PROMPT = "\n__OPENSKY_READY__\n";
const DEFAULT_LIMIT = 100_000;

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
  if (!buffer.includes("__OPENSKY_READY__")) await waitFor(0);

  async function waitFor(from, timeoutMs = options.timeoutMs ?? 15000) {
    const started = Date.now();
    while (!buffer.slice(from).includes("__OPENSKY_READY__")) {
      if (Date.now() - started > timeoutMs) {
        input.write(".break\n");
        throw new Error("REPL timed out");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  return {
    sky,
    async eval(code) {
      writes.length = 0;
      images.length = 0;
      const from = buffer.length;
      input.write(String(code).endsWith("\n") ? String(code) : `${code}\n`);
      await waitFor(from);
      const printed = buffer.slice(from).split("__OPENSKY_READY__")[0].trim();
      const combined = [...writes, printed].filter(Boolean).join("\n");
      const truncated = combined.length > limit;
      const text = truncated
        ? `${combined.slice(0, limit)}\n[output truncated at ${limit} characters]`
        : combined;
      const isError = /^(Uncaught|Thrown:)/m.test(printed);
      return { text, images: [...images], isError, truncated };
    },
    addModuleDir(dir) {
      globalThis.__openskyModuleDirs.push(dir);
      return [...globalThis.__openskyModuleDirs];
    },
    reset() {
      server.resetContext();
      server.context.sky = sky;
      server.context.nodeRepl = nodeRepl;
      sky.resetSession();
      globalThis.__openskySky = sky;
    },
    close() {
      server.close();
      input.end();
    },
  };
}
