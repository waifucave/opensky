import { register } from "node:module";
import { ACCESS_META, ACCESS_VERSION, CONNECTED_NOTICE, CONNECT_REQUEST, FREE_NOTICE, ICON_REQUEST, KIND_QUESTION, QUESTION_REQUEST, accessAnswer, accessElicitation, asideAnswer, hostAsksForAccess, hostTakes, questionAnswer } from "../access.mjs";
import { createFreeWatch } from "./free-watch.mjs";
import { createReplSession } from "./session.mjs";
import { createMossSessions } from "./moss-sessions.mjs";
import { calls } from "../call-context.mjs";
import { KIND_LOOK, LOOK_NOTICE, createLooks } from "../look.mjs";
import { desktopOperation } from "../locked-apps.mjs";
import { elicitationOutcome, jsElicitation } from "./elicit.mjs";
import { InvalidParams, validateToolArgs } from "./validate.mjs";
import { BROWSER_ONLY_SERVER_INSTRUCTIONS, HOST_MOSS, MOSS_JS_DESCRIPTION, MOSS_SERVER_INSTRUCTIONS, SERVER_INSTRUCTIONS, codexTools, mossTools, packageVersion } from "./moss.mjs";
import { forSystem } from "./text.mjs";
import { questionRef, questionShown } from "../system-question.mjs";
import { CARD_NOTICE, ENDED_NOTICE, KEYS_SECONDS, PRESSED_STOP, STOPPED_NOTICE, cardOf, createPill } from "../pill.mjs";

if (!globalThis.__openskyLoaderRegistered) {
  globalThis.__openskyLoaderRegistered = true;
  register("./loader.mjs", import.meta.url);
}

const OUTPUT_TOKEN_LIMIT = 25_000;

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
 * Newline-delimited JSON and Content-Length framing are both accepted.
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

export function listedTools(host, browserOnly, access, modules, words, extension = true) {
  const tools = host === HOST_MOSS ? mossTools(browserOnly, access, modules, extension) : codexTools();
  return JSON.parse(JSON.stringify(tools), (_, value) => (typeof value === "string" ? forSystem(value, words) : value));
}

export async function attachMcp({ input, output, sky, outputCharLimit, elicit, host, openBrowser, browserOnly, modules, extension, extensionLink, accessWaitMs, freeWatch, idleMs } = {}) {
  const moss = host === HOST_MOSS;
  let elicitSupported = false;
  // MOSS mode only: whether the host said it asks the person for access (../access.mjs). Off, nothing is asked.
  let accessOn = false;
  // What else that host takes from OpenSky: a browser that can't be used, and a person who is using the app themselves.
  let takes = {};
  let elicitSeq = 0;
  const elicitWaiters = new Map();
  const pill = createPill(sky.backend);
  // The sign is there for a host that takes the word of a press on it, and for no other.
  const signs = () => takes.stopped === true;
  const answersQuestions = () => takes[KIND_QUESTION] === true && browserOnly !== true && typeof sky.backend.answerQuestion === "function";
  // The sessions the person stopped on the screen: nothing they ask for is done until the host says that the session's use is over.
  const stoppedThere = new Set();
  const sessionOf = (message) => message.params?._meta?.["moss/session"] || null;
  /** The calls that run or wait in line, by request id. */
  const running = new Map();
  let ask = async () => {
    throw new Error("nodeRepl.createElicitation is unavailable because the MCP client does not support form elicitation");
  };
  /** Whether agents are told of the way through their browser's extension: with a link, once the host said that it takes that up. */
  const way = () => (extensionLink ? takes.connect === true : extension !== false);
  const session = await (moss ? createMossSessions : createReplSession)(sky, {
    host,
    idleMs,
    outputCharLimit,
    tokenLimit: OUTPUT_TOKEN_LIMIT,
    elicit: elicit ?? ((params) => ask(params)),
    openBrowser,
    browserOnly: browserOnly === true,
    modules: modules !== false,
    askAccess: moss ? async (request) => accessAnswer(await askHost(accessElicitation(request))) : undefined,
    askAside: moss ? async (request) => asideAnswer(await askHost(accessElicitation(request))) : undefined,
    askQuestion: moss ? async (request) => questionAnswer(await askHost(accessElicitation(request))) : undefined,
    accessOn: () => accessOn,
    get extension() { return way(); },
    extensionLink,
    hostTakes: (kind) => takes[kind] === true,
    whenFree: (who) => watch.start(who),
    acted: (session, id) => watch.stop(session, id),
    looked: (who, look) => looks.note(who, look),
    signs,
    editOwner: pill.editOwner,
    claimScreen: (call, display) => pill.claim(call, display, desktopOperation()?.stamp),
    letScreenGo: (call, keys) => (keys ? pill.letGo(call, KEYS_SECONDS) : pill.letGo(call)),
    accessWaitMs,
  });
  let framing = "content-length";
  const finishedTurns = new Set();
  const watch = createFreeWatch({
    ...freeWatch,
    idle: () => sky.backend.personIdle(),
    tell: ({ id, name, session: who, through }) => send({ jsonrpc: "2.0", method: FREE_NOTICE, params: { _meta: { [ACCESS_META]: { version: ACCESS_VERSION, id, name, session: who, ...(through ? { through: true } : {}) } } } }),
  });
  const looks = createLooks({ send: (look) => send({ jsonrpc: "2.0", method: LOOK_NOTICE, params: { _meta: { [ACCESS_META]: { version: ACCESS_VERSION, kind: KIND_LOOK, ...look } } } }) });
  // The person's browser connects only after the host opened the door for it, which it does once the person asked for that. The host
  // hears of every change, and once at the beginning.
  const connection = (hello = extensionLink.hello) => ({ version: ACCESS_VERSION, open: extensionLink.server?.listening === true, connected: Boolean(hello), extension: hello?.extensionVersion ?? null, browser: hello?.browser ?? null });
  const noticeOf = (hello) => {
    if (takes.connect) send({ jsonrpc: "2.0", method: CONNECTED_NOTICE, params: { _meta: { [ACCESS_META]: connection(hello) } } });
  };
  extensionLink?.onHello(noticeOf);
  extensionLink?.onRelease(() => noticeOf(null));
  sky.overlay = sky.overlay ?? { active: false };
  sky.backend.onStopPressed?.((owner) => {
    const whose = pill.pressed(owner);
    if (!whose) return;
    stoppedThere.add(whose.session);
    if (moss) session.endScreen(whose.session);
    for (const [, call] of running) if (call.session === whose.session) call.stop.abort(PRESSED_STOP);
    send({ jsonrpc: "2.0", method: STOPPED_NOTICE, params: { _meta: { [ACCESS_META]: { version: ACCESS_VERSION, kind: "stopped", session: whose.session } } } });
  });
  sky.backend.onDriverLost?.((owner) => pill.lost(owner));
  const send = (message) => output.write(encodeMessage(message, framing));
  function askHost(params) {
    const id = elicitSeq++;
    return new Promise((resolve) => {
      const signal = calls.getStore()?.abort?.signal;
      const cancel = () => {
        elicitWaiters.delete(id);
        resolve({ result: { action: "cancel" } });
      };
      if (signal?.aborted) return cancel();
      signal?.addEventListener("abort", cancel, { once: true });
      elicitWaiters.set(id, (message) => {
        signal?.removeEventListener("abort", cancel);
        resolve(message);
      });
      send({ jsonrpc: "2.0", id, method: "elicitation/create", params });
    });
  }
  ask = async (params) => {
    if (!elicitSupported) {
      throw new Error("nodeRepl.createElicitation is unavailable because the MCP client does not support form elicitation");
    }
    const response = await askHost(params);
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
    if (message.method === "notifications/initialized") {
      if (extensionLink) noticeOf(extensionLink.hello);
      return;
    }
    if (message.method === "notifications/cancelled") {
      // The person pressed Stop, or the host gave the call up: it ends here, whatever its script is doing.
      running.get(message.params?.requestId)?.stop.abort();
      return;
    }
    if (moss && message.method === ENDED_NOTICE) {
      // (Without a name: the one session of a host that names none.)
      const owner = sessionOf(message);
      session.endScreen(owner);
      stoppedThere.delete(owner);
      looks.end(owner);
      pill.ended(owner);
      return;
    }
    if (moss && message.method === CARD_NOTICE) {
      pill.card(cardOf(message.params));
      return;
    }
    if (message.method === "initialize") {
      elicitSupported = !moss && Boolean(message.params?.capabilities?.elicitation);
      accessOn = moss && hostAsksForAccess(message.params?.capabilities);
      takes = accessOn ? hostTakes(message.params?.capabilities) : {};
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          // To a host that asks the person, OpenSky says that it will ask, and whether js has modules: so the host
          // never takes a silent OpenSky for one that asks.
          capabilities: { tools: { listChanged: true }, ...(accessOn ? { experimental: { [ACCESS_META]: {
            version: ACCESS_VERSION, modules: modules !== false,
            ...(signs() && !browserOnly && sky.backend.pill ? { stopped: true } : {}),
            ...(sky.target === "mac" && !browserOnly && sky.backend.lockState && sky.backend.lockedState && sky.backend.pressLockedMenu ? { locked: true } : {}),
            ...(answersQuestions() ? { question: true } : {}),
          } } } : {}) },
          serverInfo: { name: "opensky", version: packageVersion() },
          instructions: forSystem(moss ? (browserOnly === true ? BROWSER_ONLY_SERVER_INSTRUCTIONS : MOSS_SERVER_INSTRUCTIONS) : SERVER_INSTRUCTIONS, sky.backend?.words),
        },
      });
      return;
    }
    if (message.method === CONNECT_REQUEST && extensionLink && takes.connect) {
      if (message.params?.open === true) await extensionLink.listen();
      else await extensionLink.close();
      send({ jsonrpc: "2.0", id: message.id, result: connection() });
      return;
    }
    if (message.method === "tools/list") {
      send({ jsonrpc: "2.0", id: message.id, result: { tools: listedTools(host, browserOnly === true, accessOn, modules !== false, sky.backend?.words, way()) } });
      void sky.backend?.startAhead?.();
      return;
    }
    if (message.method === "ping") {
      send({ jsonrpc: "2.0", id: message.id, result: {} });
      return;
    }
    // The host shows an app by its own icon beside its question (../access.mjs); an icon that can't be had is none.
    if (accessOn && message.method === ICON_REQUEST) {
      const id = message.params?.id;
      const png = typeof id === "string" && id !== "" && id.length <= 512 ? await sky.appIcon(id).catch(() => null) : null;
      send({ jsonrpc: "2.0", id: message.id, result: { png } });
      return;
    }
    if (message.method === QUESTION_REQUEST && answersQuestions()) {
      const { question, button } = message.params ?? {};
      const result = typeof button === "string" ? { end: await sky.backend.answerQuestion({ ...questionShown(question), button }) }
        : { there: (await sky.backend.systemQuestions()).some((one) => questionRef(one) === questionRef(question)) };
      send({ jsonrpc: "2.0", id: message.id, result });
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
        const stop = new AbortController();
        running.set(message.id, { stop, session: sessionOf(message) });
        const result = await callTool(name, args, message, stop.signal).finally(() => running.delete(message.id));
        // Nobody waits for the answer to a call that was given up; one the person stopped on the screen is told so.
        if (!stop.signal.aborted || stop.signal.reason === PRESSED_STOP) send({ jsonrpc: "2.0", id: message.id, result });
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

  async function callTool(name, args, message, signal) {
    if (moss && name !== "js" && name !== "js_reset") {
      return { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true };
    }
    if (name === "js") {
      if (stoppedThere.has(sessionOf(message))) return { content: [{ type: "text", text: PRESSED_STOP }], isError: true };
      if (args.code === "") {
        return {
          content: [{ type: "text", text: "js expects non-empty JavaScript source" }],
          isError: true,
        };
      }
      const callMeta = message.params?._meta ?? {};
      if (elicitSupported) {
        await ask(jsElicitation({
          code: args.code,
          title: args.title,
          timeout_ms: args.timeout_ms,
          description: MOSS_JS_DESCRIPTION,
          meta: callMeta,
        }));
      }
      const evaluated = await session.eval(args.code, {
        timeoutMs: args.timeout_ms,
        meta: callMeta,
        signal,
      });
      if (!moss && ((evaluated.touched.apps.length && !sky.backend.pointer) || evaluated.touched.browsers.length)) {
        await sky.setOverlay?.(true);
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
      if (!content.length) content.push({ type: "text", text: "" });
      return { content, isError: evaluated.isError };
    }
    if (name === "js_reset") {
      await session.reset(message.params?._meta?.["moss/session"], signal);
      // A session without a name can't be told apart from the next one: a reset is its new beginning.
      if (sessionOf(message) === null && !signal.aborted) stoppedThere.delete(null);
      return { content: [{ type: "text", text: "js kernel reset" }], isError: false };
    }
    if (name === "turn_ended") {
      const key = `${args.session_id}\0${args.turn_id}`;
      if (!finishedTurns.has(key)) {
        finishedTurns.add(key);
        await sky.setOverlay?.(false);
        await sky.endWindows?.();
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
    watch.close();
    looks.close();
    // Let go of held keys and restore the clipboard, then stop the runtime.
    closing ??= (async () => {
      if (moss) await session.close();
      try {
        if (!moss) await sky.endWindows?.();
        await sky.turnEnded({ hook_event_name: "server_shutdown" });
      } catch {
        // The helper may already be gone.
      }
      if (!moss) await session.close();
    })();
    return closing;
  }

  return {
    session,
    shutdown,
    close() {
      watch.close();
      looks.close();
      session.close();
    },
  };
}

export async function serveStdio(sky, { host, browserOnly, modules } = {}) {
  let extensionLink;
  if (host === HOST_MOSS) {
    // A host may ship without these files: apps and its own browser still work.
    const client = await import("../browser/extension-client.mjs").catch(() => null);
    if (client) extensionLink = new client.ExtensionClient({ socketPath: process.env.OPENSKY_BROWSER_SOCKET });
  }
  const attached = await attachMcp({ input: process.stdin, output: process.stdout, sky, host, browserOnly, modules, extensionLink });
  if (host === HOST_MOSS) {
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await attached.shutdown();
      await extensionLink?.close().catch(() => {});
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
