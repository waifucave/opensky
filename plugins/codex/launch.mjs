import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(root, "runtime", "src", "cli.mjs");
const helperBinary = path.join(root, "runtime", "build", "OpenSky Helper.app", "Contents", "MacOS", "opensky-helper");

if (!existsSync(cli)) {
  console.error(`opensky plugin is missing its runtime at ${cli}. Run node scripts/bundle-codex-plugin.mjs from the repo.`);
  process.exit(1);
}

function browserBackendEnabled() {
  const surfaces = process.env.CUA_REPL_ENABLED_SURFACES;
  if (surfaces == null || surfaces === "") return false;
  return surfaces.split(",").map((part) => part.trim()).includes("browser");
}

const runtime = path.join(root, "runtime");
const playwright = path.join(runtime, "node_modules", "playwright");
if (browserBackendEnabled() && existsSync(path.join(runtime, "package.json")) && !existsSync(playwright)) {
  const cache = mkdtempSync(path.join(tmpdir(), "opensky-npm-"));
  try {
    const installed = spawnSync("npm", [
      "install",
      "--omit=dev",
      "--no-audit",
      "--no-fund",
      "--cache",
      cache,
    ], {
      cwd: runtime,
      stdio: ["ignore", 2, 2],
    });
    if (installed.status !== 0) process.exit(installed.status ?? 1);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

// The helper is its own app, built into the plugin by scripts/bundle-codex-plugin.mjs on macOS.
// Nothing is compiled here. A socket the engine already serves needs no bundled app.
const backend = process.env.OPENSKY_BACKEND;
if (
  process.platform === "darwin"
  && !process.env.OPENSKY_HELPER_SOCKET
  && (!backend || backend === "macos" || backend === "mac")
  && !existsSync(helperBinary)
) {
  console.error(`opensky plugin: OpenSky Helper.app is missing (expected ${helperBinary}). Rebuild the plugin on a Mac with node scripts/bundle-codex-plugin.mjs, which builds the helper app into it.`);
  process.exit(1);
}

const child = spawn(process.execPath, [cli, "repl"], { stdio: "inherit" });

function onSignal(signal) {
  process.removeListener("SIGTERM", onTerm);
  process.removeListener("SIGINT", onInt);
  if (!child.killed) child.kill(signal);
}

function onTerm() { onSignal("SIGTERM"); }
function onInt() { onSignal("SIGINT"); }

process.on("SIGTERM", onTerm);
process.on("SIGINT", onInt);

child.on("exit", (code, signal) => {
  process.removeListener("SIGTERM", onTerm);
  process.removeListener("SIGINT", onInt);
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
