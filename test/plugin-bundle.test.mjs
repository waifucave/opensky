import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

function insideMarketplace(root, sourcePath) {
  if (typeof sourcePath !== "string" || !sourcePath.startsWith("./")) return false;
  if (sourcePath.split(/[\\/]/).includes("..")) return false;
  const resolved = path.resolve(root, sourcePath);
  const relative = path.relative(root, resolved);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

test("the marketplace manifest is local and the server starts from another cwd", async () => {
  const built = spawnSync(process.execPath, ["scripts/bundle-codex-plugin.mjs"], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const root = path.resolve("build/codex-marketplace");
  const manifestPath = path.join(root, ".agents", "plugins", "marketplace.json");
  const market = JSON.parse(await readFile(manifestPath, "utf8"));
  const sourcePath = market.plugins[0].source.path;
  assert.equal(insideMarketplace(root, sourcePath), true);
  assert.equal(existsSync(path.join(root, sourcePath, "launch.mjs")), true);
  const runtimePackage = JSON.parse(await readFile(path.join(root, sourcePath, "runtime", "package.json"), "utf8"));
  assert.equal(typeof runtimePackage.dependencies.playwright, "string");

  const copy = await mkdtemp(path.join(tmpdir(), "opensky-market-"));
  const foreign = await mkdtemp(path.join(tmpdir(), "opensky-cwd-"));
  let child;
  try {
    await cp(root, copy, { recursive: true });
    const plugin = path.resolve(copy, sourcePath);
    const mcp = JSON.parse(await readFile(path.join(plugin, ".mcp.json"), "utf8"));
    const server = mcp.mcpServers.cua_repl;
    assert.equal(server.cwd, "${PLUGIN_ROOT}");
    assert.equal(server.args[0], "${PLUGIN_ROOT}/launch.mjs");
    const expand = (value) => String(value).replaceAll("${PLUGIN_ROOT}", plugin);
    child = spawn(process.execPath, server.args.map(expand), {
      cwd: foreign,
      env: { ...process.env, OPENSKY_BACKEND: "memory" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    const deadline = Date.now() + 8000;
    while (!stdout.includes("\"js\"") && Date.now() < deadline) {
      if (child.exitCode != null) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(stderr.includes("Cannot find module"), false, stderr);
    assert.match(stdout, /"name":"js"/);
    assert.notEqual(path.resolve(foreign), path.resolve(plugin));
  } finally {
    child?.kill("SIGTERM");
    await rm(copy, { recursive: true, force: true });
    await rm(foreign, { recursive: true, force: true });
  }
});
