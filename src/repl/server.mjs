import { register } from "node:module";
import { createReplSession } from "./session.mjs";
import { elicitationOutcome, jsElicitation } from "./elicit.mjs";
import { JS_TOOL_DESCRIPTION } from "./js-description.mjs";
import { InvalidParams, validateToolArgs } from "./validate.mjs";
import { HOST_MOSS, MOSS_SERVER_INSTRUCTIONS, mossTools, packageVersion } from "./moss.mjs";

if (!globalThis.__openskyLoaderRegistered) {
  globalThis.__openskyLoaderRegistered = true;
  register("./loader.mjs", import.meta.url);
}

const OUTPUT_TOKEN_LIMIT = 25_000;

function sortedKeys(value) {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = sortedKeys(value[key]);
  return out;
}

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
    description: JS_TOOL_DESCRIPTION,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["code"],
      properties: {
        code: { type: "string", description: "Source for one cell in the persistent cua_repl kernel." },
        timeout_ms: {
          type: "integer",
          minimum: 1,
          description: "How many milliseconds the cell may run. Omitted calls stop at 30000.",
        },
        title: { type: "string", minLength: 1, maxLength: 80, description: "A short label, for the user, of what this cell does." },
      },
    },
  },
  {
    name: "js_add_node_module_dir",
    description: "Register a node_modules directory so later cells can import its packages. The registration survives js_reset.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: {
          type: "string",
          minLength: 1,
          description: "Absolute filesystem path of the node_modules directory to register.",
        },
      },
    },
  },
  {
    name: "js_reset",
    description: "Drop every binding in the persistent JavaScript session. The next js call starts a fresh runtime for the enabled surfaces. Open browser tabs and native apps stay open, and their contents stay as they are.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "turn_ended",
    description: "Tell trusted libraries that this Codex turn is over. A second notice for the same session and turn is ignored.",
    annotations: { idempotentHint: true },
    _meta: { ui: { visibility: [] } },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["hook_event_name", "session_id", "turn_id"],
      properties: {
        hook_event_name: { type: "string", minLength: 1 },
        session_id: { type: "string", minLength: 1 },
        turn_id: { type: "string", minLength: 1 },
      },
    },
  },
];

export function listedTools(host) {
  return host === HOST_MOSS ? mossTools() : TOOLS;
}

export async function attachMcp({ input, output, sky, outputCharLimit, elicit, host } = {}) {
  const moss = host === HOST_MOSS;
  let elicitSupported = false;
  let elicitSeq = 0;
  const elicitWaiters = new Map();
  let ask = async () => {
    throw new Error("nodeRepl.createElicitation is unavailable because the MCP client does not support form elicitation");
  };
  const session = await createReplSession(sky, {
    host,
    // MOSS mode does the end-of-turn work after every call: held keys go up and a
    // clipboard an interrupted paste changed is put back.
    afterCell: moss ? async () => {
      await sky.turnEnded({ hook_event_name: "js_call_end" });
      sky.turnEvents.length = 0;
    } : undefined,
    outputCharLimit,
    tokenLimit: OUTPUT_TOKEN_LIMIT,
    elicit: elicit ?? ((params) => ask(params)),
  });
  let framing = "content-length";
  const finishedTurns = new Set();
  const claims = new Map();
  sky.overlay = sky.overlay ?? { active: false };
  const send = (message) => output.write(encodeMessage(message, framing));
  ask = async (params) => {
    if (!elicitSupported) {
      throw new Error("nodeRepl.createElicitation is unavailable because the MCP client does not support form elicitation");
    }
    const id = elicitSeq++;
    const response = await new Promise((resolve) => {
      elicitWaiters.set(id, resolve);
      send({ jsonrpc: "2.0", id, method: "elicitation/create", params });
    });
    const failure = elicitationOutcome(response, params?._meta?.tool_params_display?.[0]?.value);
    if (failure) throw failure;
    return true;
  };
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
    if (message.id != null && message.method == null && elicitWaiters.has(message.id)) {
      const resolve = elicitWaiters.get(message.id);
      elicitWaiters.delete(message.id);
      resolve(message);
      return;
    }
    if (message.method === "notifications/initialized" || message.method === "notifications/cancelled") return;
    if (message.method === "initialize") {
      elicitSupported = !moss && Boolean(message.params?.capabilities?.elicitation);
      if (moss) {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "opensky", version: packageVersion() },
            instructions: MOSS_SERVER_INSTRUCTIONS,
          },
        });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { experimental: { "codex/sandbox-state-meta": {} }, tools: { listChanged: true } },
          serverInfo: { name: "rmcp", version: "1.5.0" },
          instructions: "UI automation through cua_repl using the initialized cua API.",
        },
      });
      return;
    }
    if (message.method === "tools/list") {
      send({ jsonrpc: "2.0", id: message.id, result: { tools: listedTools(host) } });
      return;
    }
    if (message.method === "ping") {
      send({ jsonrpc: "2.0", id: message.id, result: {} });
      return;
    }
    if (message.method === "resources/list") {
      send({ jsonrpc: "2.0", id: message.id, result: { resources: [] } });
      return;
    }
    if (message.method === "prompts/list") {
      send({ jsonrpc: "2.0", id: message.id, result: { prompts: [] } });
      return;
    }
    if (message.method === "tools/call") {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      try {
        if (name === "js" || name === "js_reset" || (!moss && (name === "turn_ended" || name === "js_add_node_module_dir"))) {
          validateToolArgs(name, args);
        }
        const result = await callTool(name, args, message);
        send({ jsonrpc: "2.0", id: message.id, result });
      } catch (error) {
        if (error instanceof InvalidParams || error?.rpcCode === -32602) {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: error.message } });
          return;
        }
        throw error;
      }
      return;
    }
    if (message.id != null) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: String(message.method ?? "") },
      });
    }
  }

  async function callTool(name, args, message) {
    if (moss && name !== "js" && name !== "js_reset") {
      return { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true };
    }
    if (name === "js") {
      if (args.code === "") {
        return {
          content: [{ type: "text", text: "js expects non-empty JavaScript source" }],
          isError: true,
          ...(moss ? {} : { _meta: { "codex/telemetry": { error_code: "execution_rejected" } } }),
        };
      }
      const callMeta = message.params?._meta ?? {};
      if (elicitSupported) {
        await ask(jsElicitation({
          code: args.code,
          title: args.title,
          timeout_ms: args.timeout_ms,
          description: JS_TOOL_DESCRIPTION,
          meta: callMeta,
        }));
      }
      sky.currentCallMeta = callMeta;
      const evaluated = await session.eval(args.code, {
        timeoutMs: args.timeout_ms,
        meta: callMeta,
      });
      sky.currentCallMeta = null;
      if (!moss && (evaluated.touched.apps.length || evaluated.touched.browsers.length)) {
        await sky.setOverlay?.(true);
        const meta = message.params?._meta ?? {};
        const sessionId = meta.sessionId ?? meta["x-codex-turn-metadata"]?.session_id ?? null;
        if (sessionId) {
          const claim = claims.get(sessionId) ?? { apps: new Set(), tabs: new Set() };
          for (const app of evaluated.touched.apps) claim.apps.add(app);
          for (const browser of evaluated.touched.browsers) claim.tabs.add(browser);
          claims.set(sessionId, claim);
        }
      }
      const content = [];
      if (evaluated.intro) content.push({ type: "text", text: evaluated.intro });
      const pieces = Array.isArray(evaluated.output) && (evaluated.output.length || !evaluated.text)
        ? evaluated.output
        : [
          ...(evaluated.emits ?? []),
          ...(evaluated.text ? [{ type: "text", text: evaluated.text, kind: "write" }] : []),
          ...(evaluated.images ?? []).map((image) => ({ type: "image", ...image })),
        ];
      const emitText = [];
      const writeText = [];
      const images = [];
      for (const item of pieces) {
        if (item?.type === "image") images.push(item);
        else if (item?.kind === "write") writeText.push(item.text ?? "");
        else if (item?.text) emitText.push(item.text);
      }
      if (emitText.length) content.push({ type: "text", text: emitText.join("") });
      for (const item of images) {
        content.push({
          type: "image",
          data: Buffer.from(item.bytes ?? []).toString("base64"),
          mimeType: item.mimeType ?? "image/jpeg",
        });
      }
      if (writeText.length) content.push({ type: "text", text: writeText.join("") });
      if (moss) {
        if (!content.length) content.push({ type: "text", text: "" });
        return { content, isError: evaluated.isError };
      }
      const meta = {};
      const skipDuration = evaluated.errorCode === "execution_timeout" || evaluated.errorKind === "syntax_error";
      if (!skipDuration) meta["codex/nodeReplExecutionDurationMs"] = evaluated.durationMs;
      const sequence = evaluated.touched.sequence ?? [];
      const last = sequence[sequence.length - 1];
      if (last?.kind === "browser") {
        meta["codex/toolSurface"] = {
          backend: "chrome",
          browserFamily: "chrome",
          browserId: last.id,
          kind: "browserUse",
        };
      } else if (last?.kind === "app") {
        meta["codex/toolSurface"] = {
          app: { appId: last.id, kind: "appId" },
          kind: "computerUse",
        };
      } else if (evaluated.invalidApp) {
        meta["codex/toolSurface"] = { app: null, kind: "computerUse" };
      }
      if (evaluated.touched.browsers.length) {
        meta["codex/browserUse"] = true;
        meta.browser_use = {};
      }
      if (evaluated.isError) {
        meta["codex/telemetry"] = { error_code: evaluated.errorKind || evaluated.errorCode || "unknown" };
      }
      if (!content.length) content.push({ type: "text", text: "" });
      return { content, isError: evaluated.isError, _meta: sortedKeys(meta) };
    }
    if (name === "js_reset") {
      await session.reset();
      return { content: [{ type: "text", text: "js kernel reset" }], isError: false };
    }
    if (name === "turn_ended") {
      const key = `${args.session_id}\0${args.turn_id}`;
      if (!finishedTurns.has(key)) {
        finishedTurns.add(key);
        claims.delete(args.session_id);
        await sky.setOverlay?.(false);
        await sky.turnEnded(args);
      }
      return { content: [{ type: "text", text: "{}" }], isError: false };
    }
    if (name === "js_add_node_module_dir") {
      await session.addModuleDir(args.path);
      return { content: [{ type: "text", text: "true" }], isError: false };
    }
    return { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true };
  }

  let closing = null;
  async function shutdown() {
    // Let go of held keys and restore the clipboard, then stop the runtime.
    closing ??= (async () => {
      try {
        await sky.turnEnded({ hook_event_name: "server_shutdown" });
      } catch {
        // The helper may already be gone.
      }
      await session.close();
    })();
    return closing;
  }

  return {
    session,
    shutdown,
    close() {
      session.close();
    },
  };
}

export async function serveStdio(sky, { host } = {}) {
  const attached = await attachMcp({ input: process.stdin, output: process.stdout, sky, host });
  if (host === HOST_MOSS) {
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await attached.shutdown();
      try {
        await sky.backend?.close?.();
      } catch {
        // Nothing left to tell.
      }
      process.exit(0);
    };
    process.stdin.on("end", stop);
    process.stdin.on("close", stop);
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  }
  process.stdin.resume();
  return attached;
}
