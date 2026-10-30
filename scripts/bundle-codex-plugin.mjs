import { cp, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plugin = path.join(root, "build", "codex-plugin");
const runtime = path.join(plugin, "runtime");

await rm(plugin, { recursive: true, force: true });
await mkdir(plugin, { recursive: true });
await cp(path.join(root, "plugins", "codex", "launch.mjs"), path.join(plugin, "launch.mjs"));
await cp(path.join(root, "plugins", "codex", ".mcp.json"), path.join(plugin, ".mcp.json"));
await cp(path.join(root, "plugins", "codex", ".codex-plugin"), path.join(plugin, ".codex-plugin"), { recursive: true });
await cp(path.join(root, "plugins", "codex", "INSTALL.md"), path.join(plugin, "INSTALL.md"));
await cp(path.join(root, "src"), path.join(runtime, "src"), { recursive: true });
await mkdir(path.join(runtime, "drivers", "macos"), { recursive: true });
await cp(
  path.join(root, "drivers", "macos", "SkyDriver.swift"),
  path.join(runtime, "drivers", "macos", "SkyDriver.swift"),
);
await stat(path.join(runtime, "src", "cli.mjs"));
console.log(plugin);
