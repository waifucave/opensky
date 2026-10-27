import { register } from "node:module";
import { createReplSession } from "./session.mjs";

if (!globalThis.__openskyLoaderRegistered) {
  globalThis.__openskyLoaderRegistered = true;
  register("./loader.mjs", import.meta.url);
}

const OUTPUT_LIMIT = 100_000;

export function encodeMessage(message) {
  const body = Buffer.from(JSON.stringify(message));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

export function createFrameParser(onMessage) {
  let buf = Buffer.alloc(0);
  return function push(chunk) {
    buf = Buffer.concat([buf, Buffer.from(chunk)]);
    while (true) {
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
      onMessage(JSON.parse(body));
    }
  };
}

const TOOLS = [
  {
    name: "js",
    description: "Evaluate JavaScript in the persistent computer-use REPL.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        code: { type: "string" },
        script: { type: "string" },
        source: { type: "string" },
      },
    },
  },
  {
    name: "js_reset",
    description: "Clear REPL bindings and sky diff memory.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "turn_ended",
    description: "Release held keys and restore a clipboard left dirty by an interrupted paste.",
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
    description: "Add a directory that later imports can resolve from.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
];

export async function attachMcp({ input, output, sky, outputCharLimit = OUTPUT_LIMIT }) {
  const session = await createReplSession(sky, { outputCharLimit });
  const send = (message) => output.write(encodeMessage(message));
  const parser = createFrameParser(async (message) => {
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
      const evaluated = await session.eval(code);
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
