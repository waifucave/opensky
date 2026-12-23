#!/usr/bin/env node
import { createSky } from "./sky.mjs";
import { defaultBackendName } from "./backends/index.mjs";
import { Computer, createMemoryDisplay } from "./openai/computer.mjs";
import { anthropicToActions } from "./openai/anthropic.mjs";
import { anthropicTools, computerTool, jsTool } from "./openai/schema.mjs";
import { resolveModel, runLoop } from "./loop.mjs";
import { createReplSession } from "./repl/session.mjs";
import { serveStdio } from "./repl/server.mjs";
import { HOST_MOSS, modulesEnv, extensionEnv, resolveHost } from "./repl/moss.mjs";

const args = process.argv.slice(2);
const command = args[0] && !args[0].startsWith("--") ? args[0] : "help";
const flags = parseFlags(args[0] && !args[0].startsWith("--") ? args.slice(1) : args);

if (command === "help" || flags.help) {
  console.log(`opensky commands
  repl              OpenSky's MCP server on stdio (js, js_add_node_module_dir, js_reset; turn_ended is for hooks)
                    --host moss (or OPENSKY_HOST=moss): js and js_reset only, no prompts of its own, native apps and the browser attach
  doctor            Check the desktop backend
  js --code CODE    Evaluate one script against sky
  loop              OpenRouter tool loop. --model sonnet|deepseek. --mock when you have no key
  contract          Run the behaviour contract on the memory backend and write contract-report.json and contract-report.md
  macos-smoke       Same entry as node scripts/macos-smoke.mjs: drives TextEdit on this Mac
  browser-host install [--dev] [--dry-run] [--user-data-dir DIR]
                    Install the Winter native-messaging host. This grants nothing by itself.

  --backend memory|linux|macos|windows
  --schema js|openai|anthropic
`);
  process.exit(0);
}

const backendName = flags.backend ?? (command === "loop" || command === "js" ? "memory" : undefined);

if (command === "repl") {
  let host;
  try {
    host = resolveHost(flags.host);
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const browserOnly = process.env.OPENSKY_BROWSER_ONLY === "1";
  const chosen = browserOnly ? "memory" : (backendName ?? defaultBackendName());
  if (host === HOST_MOSS && (chosen === "macos" || chosen === "mac") && !process.env.OPENSKY_HELPER_SOCKET) {
    // MOSS starts the helper and passes its socket. Nothing here starts, builds or installs one.
    console.error("OPENSKY_HELPER_SOCKET is not set. In MOSS mode the app helper is reached over that socket.");
    process.exit(2);
  }
  const sky = await createSky({ backendName: chosen, grants: host === HOST_MOSS });
  await serveStdio(sky, { host, browserOnly, modules: host !== HOST_MOSS || modulesEnv(), extension: extensionEnv() });
} else if (command === "doctor") {
  const sky = await createSky({ backendName });
  const report = await sky.backend.doctor?.() ?? { platform: sky.target };
  console.log(JSON.stringify(report, null, 2));
  await sky.backend.close?.();
} else if (command === "js") {
  const sky = await createSky({ backendName: backendName ?? "memory" });
  const session = await createReplSession(sky);
  const result = await session.eval(flags.code ?? "await sky.list_apps()");
  console.log(result.text);
  session.close();
  await sky.backend.close?.();
  process.exit(result.isError ? 1 : 0);
} else if (command === "loop") {
  const sky = flags.backend === "browser"
    ? null
    : await createSky({ backendName: backendName ?? "memory" });
  const schema = flags.schema ?? "js";
  const tools = schema === "openai" ? [computerTool()] : schema === "anthropic" ? anthropicTools() : [jsTool()];
  const mock = flags.mock || !process.env.OPENROUTER_API_KEY;
  const session = sky ? await createReplSession(sky) : null;
  const display = createMemoryDisplay({ width: 1280, height: 720, environment: "linux" });
  const computer = new Computer(display, { width: 1280, height: 720 });
  const result = await runLoop({
    model: resolveModel(flags.model),
    schema,
    mock,
    tools,
    task: flags.task,
    execute: async (call) => executeCall(call, { schema, session, sky, computer }),
  });
  console.log(JSON.stringify({ model: result.model, mock, last: result.messages.at(-1) }, null, 2));
  session?.close();
  await sky?.backend.close?.();
} else if (command === "contract") {
  const { runContractReport } = await import("../contract/run.mjs");
  const report = await runContractReport({ backend: flags.backend ?? "memory" });
  console.log(report.markdownPath);
  process.exit(report.failed ? 1 : 0);
} else if (command === "macos-smoke") {
  const { runMacSmoke } = await import("../scripts/macos-smoke.mjs");
  const code = await runMacSmoke(process.argv.slice(3));
  process.exit(code);
} else if (command === "browser-host") {
  if (args[1] !== "install") {
    console.error("Usage: opensky browser-host install [--dev] [--dry-run] [--user-data-dir DIR]");
    process.exit(2);
  }
  const userDataDir = flags["user-data-dir"];
  if (userDataDir != null && typeof userDataDir !== "string") {
    console.error("Usage: opensky browser-host install [--dev] [--dry-run] [--user-data-dir DIR]");
    process.exit(2);
  }
  const { installBrowserHost } = await import("./browser/host-manifest.mjs");
  const result = await installBrowserHost({
    dev: Boolean(flags.dev),
    dryRun: Boolean(flags["dry-run"] || flags.dryRun),
    userDataDir,
  });
  console.log(formatHostInstall(result));
} else {
  console.error(`Unknown command ${command}`);
  process.exit(2);
}

async function executeCall(call, context) {
  const name = call.function?.name;
  const args = JSON.parse(call.function?.arguments || "{}");
  if (name === "js") {
    const evaluated = await context.session.eval(args.code);
    return evaluated.text;
  }
  if (name === "computer") {
    const output = await context.computer.runCall({ call_id: call.id, ...args });
    return { type: output.output.type, detail: output.output.detail ?? null };
  }
  const translated = anthropicToActions(name, args);
  if (!translated.supported) return translated;
  const output = await context.computer.runCall({ call_id: call.id, actions: translated.actions });
  return { type: output.output.type };
}

function formatHostInstall(result) {
  const lines = [
    `Host ${result.name}`,
    `Launcher ${result.launcherPath}`,
  ];
  const written = result.dryRun ? result.wouldWrite ?? [] : result.wrote;
  lines.push(result.dryRun ? "Would write:" : "Wrote:");
  if (!written.length && !(result.unchanged ?? []).length) {
    lines.push("  no installed Chromium browser support directory was found");
  }
  for (const file of written) lines.push(`  ${file}`);
  for (const file of result.unchanged ?? []) lines.push(`  unchanged ${file}`);
  for (const key of result.dryRun ? result.wouldRegister ?? [] : result.registry ?? []) {
    lines.push(`  registry HKCU\\${key}\\NativeMessagingHosts\\${result.name}`);
  }
  lines.push("Installing the host does not grant access. In Winter for Chrome, turn on “Let opensky use this browser too”.");
  lines.push("Quit the browser and open it again if it was already running so it reloads native messaging hosts.");
  return lines.join("\n");
}

function parseFlags(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next == null || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      index += 1;
    }
  }
  return out;
}
