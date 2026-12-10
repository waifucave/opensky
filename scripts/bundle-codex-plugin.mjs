import { spawnSync } from "node:child_process";
import { cp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const market = path.join(root, "build", "codex-marketplace");
const plugin = path.join(market, "opensky");
const runtime = path.join(plugin, "runtime");

await rm(market, { recursive: true, force: true });
await mkdir(path.join(market, ".agents", "plugins"), { recursive: true });
await mkdir(plugin, { recursive: true });
await cp(path.join(root, "plugins", "codex", "launch.mjs"), path.join(plugin, "launch.mjs"));
await cp(path.join(root, "plugins", "codex", ".mcp.json"), path.join(plugin, ".mcp.json"));
await cp(path.join(root, "plugins", "codex", ".codex-plugin"), path.join(plugin, ".codex-plugin"), { recursive: true });
await cp(path.join(root, "plugins", "codex", "INSTALL.md"), path.join(plugin, "INSTALL.md"));
await cp(path.join(root, "src"), path.join(runtime, "src"), { recursive: true });
if (process.platform === "darwin") {
  // The helper is its own app; src/backends/macos.mjs finds it at runtime/build/.
  const { buildHelper } = await import("./build-helper.mjs");
  buildHelper({ dev: false, out: path.join(runtime, "build"), sign: "-", keychain: null, hardened: true });
} else {
  console.log("OpenSky Helper.app is built into the plugin only on macOS; this bundle has no helper.");
}
await writeFile(path.join(runtime, "package.json"), `${JSON.stringify({
  name: "opensky-runtime",
  private: true,
  type: "module",
  dependencies: { playwright: "^1.56.1" },
}, null, 2)}\n`);
await writeFile(path.join(market, ".agents", "plugins", "marketplace.json"), `${JSON.stringify({
  name: "opensky",
  plugins: [
    {
      name: "opensky",
      source: { source: "local", path: "./opensky" },
      description: "Computer use through the cua_repl JavaScript runtime.",
    },
  ],
}, null, 2)}\n`);
await stat(path.join(runtime, "src", "cli.mjs"));
const bundledPlaywright = path.join(runtime, "node_modules", "playwright");
if (!existsSync(bundledPlaywright) && process.env.OPENSKY_SKIP_PLAYWRIGHT_BUNDLE !== "1") {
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
      stdio: ["ignore", "inherit", "inherit"],
    });
    if (installed.status !== 0) {
      console.error("Playwright was not bundled. A browser-enabled launch can install it into this plugin copy.");
    }
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
}
console.log(market);
