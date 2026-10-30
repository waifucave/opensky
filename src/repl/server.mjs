import { register } from "node:module";
import { createReplSession } from "./session.mjs";

if (!globalThis.__openskyLoaderRegistered) {
  globalThis.__openskyLoaderRegistered = true;
  register("./loader.mjs", import.meta.url);
}

const OUTPUT_LIMIT = 100_000;

export function encodeMessage(message, framing = "content-length") {
  const body = Buffer.from(JSON.stringify(message));
  if (framing === "ndjson") return Buffer.concat([body, Buffer.from("\n")]);
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

function headerStarts(buf) {
  const head = buf.slice(0, 24).toString("utf8").trimStart().toLowerCase();
  return head.startsWith("content-length") || head.startsWith("content-type");
}

/**
 * Codex speaks newline-delimited JSON. The LSP Content-Length framing still works.
 * The second argument tells the caller which framing the message used.
 */
export function createFrameParser(onMessage) {
  let buf = Buffer.alloc(0);
  return function push(chunk) {
    buf = Buffer.concat([buf, Buffer.from(chunk)]);
    while (buf.length) {
      let skip = 0;
      while (skip < buf.length && (buf[skip] === 10 || buf[skip] === 13)) skip += 1;
      if (skip) buf = buf.slice(skip);
      if (!buf.length) return;
      if (buf[0] === 0x7b || buf[0] === 0x5b) {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        const line = buf.slice(0, nl).toString("utf8").replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        onMessage(JSON.parse(line), { framing: "ndjson" });
        continue;
      }
      if (!headerStarts(buf) && buf.includes(0x0a)) {
        throw new Error("MCP frame is missing Content-Length");
      }
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) return;
      const header = buf.slice(0, sep).toString("utf8");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) throw new Error("MCP frame is missing Content-Length");
      const length = Number(match[1]);
      const start = sep + 4;
      if (buf.length < start + length) return;
      const body = buf.slice(start, start + length).toString("utf8");
      buf = buf.slice(start + length);
      onMessage(JSON.parse(body), { framing: "content-length" });
    }
  };
}

const TOOLS = [
  {
    name: "js",
    description: "Evaluate one JavaScript cell in the persistent computer-use REPL. The whole cell runs in order, including top-level await and multiple lines. Bindings persist until js_reset. sky is the computer-use API. nodeRepl.write(text) returns text, and nodeRepl.emitImage({ bytes, mimeType }) returns an image. nodeRepl.cwd, nodeRepl.homeDir, nodeRepl.tmpDir, and nodeRepl.env are the process environment. timeout_ms overrides the 30 second limit. code, script, and source are the same field.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short label for the cell. It is not evaluated." },
        code: { type: "string", description: "JavaScript source. Multi-line cells and await are one evaluation." },
        script: { type: "string", description: "Alias of code." },
        source: { type: "string", description: "Alias of code." },
        timeout_ms: { type: "number", description: "How long to wait for this cell, in milliseconds. The default is 30000." },
      },
    },
  },
  {
    name: "js_reset",
    description: "Clear REPL bindings and sky's accessibility diff memory. sky and nodeRepl are restored. nodeRepl.cwd, nodeRepl.homeDir, nodeRepl.tmpDir, and nodeRepl.env remain available.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "turn_ended",
    description: "Call when the model turn ends. Releases held keys and restores a clipboard left dirty by an interrupted paste. Pass hook_event_name, session_id, and turn_id when the host provides them.",
    inputSchema: {
      type: "object",
      properties: {
        hook_event_name: { type: "string" },
        session_id: { type: "string" },
        turn_id: { type: "string" },
      },
    },
  },
  {
    name: "js_add_node_module_dir",
    description: "Add a directory that later import() calls in js cells can resolve packages from. The directory is searched as <dir>/node_modules/<name> and as a direct module file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Absolute directory to add to module resolution." } },
      required: ["path"],
    },
  },
];

export async function attachMcp({ input, output, sky, outputCharLimit = OUTPUT_LIMIT }) {
  const session = await createReplSession(sky, { outputCharLimit });
  let framing = "content-length";
  const send = (message) => output.write(encodeMessage(message, framing));
  const parser = createFrameParser(async (message, meta) => {
    if (meta?.framing) framing = meta.framing;
    try {
      await handle(message);
    } catch (error) {
      if (message.id != null) {
        send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
        });
      }
    }
  });
  input.on("data", (chunk) => parser(chunk));

  async function handle(message) {
    if (message.method === "notifications/initialized" || message.method === "notifications/cancelled") return;
    if (message.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "opensky-repl", version: "0.1.0" },
        },
      });
      return;
    }
    if (message.method === "tools/list") {
      send({ jsonrpc: "2.0", id: message.id, result: { tools: TOOLS } });
      return;
    }
    if (message.method === "tools/call") {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      const result = await callTool(name, args);
      send({ jsonrpc: "2.0", id: message.id, result });
      return;
    }
    if (message.id != null) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `Unknown method ${message.method}` },
      });
    }
  }

  async function callTool(name, args) {
    if (name === "js") {
      const code = args.code ?? args.script ?? args.source;
      if (typeof code !== "string") {
        return { content: [{ type: "text", text: "js requires code" }], isError: true };
      }
      const timeout = Number(args.timeout_ms);
      const evaluated = await session.eval(code, {
        timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
      });
      const content = [];
      if (evaluated.text) content.push({ type: "text", text: evaluated.text });
      for (const image of evaluated.images) {
        content.push({
          type: "image",
          data: Buffer.from(image.bytes).toString("base64"),
          mimeType: image.mimeType,
        });
      }
      if (!content.length) content.push({ type: "text", text: "" });
      return { content, isError: evaluated.isError };
    }
    if (name === "js_reset") {
      session.reset();
      return { content: [{ type: "text", text: "reset" }], isError: false };
    }
    if (name === "turn_ended") {
      const result = await sky.turnEnded(args);
      return { content: [{ type: "text", text: JSON.stringify(result) }], isError: false };
    }
    if (name === "js_add_node_module_dir") {
      const dirs = session.addModuleDir(args.path);
      return { content: [{ type: "text", text: JSON.stringify({ dirs }) }], isError: false };
    }
    return { content: [{ type: "text", text: `Unknown tool ${name}` }], isError: true };
  }

  return {
    session,
    close() {
      session.close();
    },
  };
}

export async function serveStdio(sky) {
  const attached = await attachMcp({ input: process.stdin, output: process.stdout, sky });
  process.stdin.resume();
  return attached;
}
