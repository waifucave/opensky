import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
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

test("the marketplace manifest is local and the server starts from another cwd", { timeout: 180_000 }, async () => {
  const built = spawnSync(process.execPath, ["scripts/bundle-codex-plugin.mjs"], {
    encoding: "utf8",
    env: { ...process.env, OPENSKY_SKIP_PLAYWRIGHT_BUNDLE: "1" },
  });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const root = path.resolve("build/codex-marketplace");
  const manifestPath = path.join(root, ".agents", "plugins", "marketplace.json");
  const market = JSON.parse(await readFile(manifestPath, "utf8"));
  const sourcePath = market.plugins[0].source.path;
  assert.equal(insideMarketplace(root, sourcePath), true);
  assert.equal(existsSync(path.join(root, sourcePath, "launch.mjs")), true);
  async function assertNoNpmCache(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      assert.equal(entry.name.includes(".npm-cache"), false, path.join(dir, entry.name));
      if (entry.isDirectory()) await assertNoNpmCache(path.join(dir, entry.name));
    }
  }
  await assertNoNpmCache(root);
  const runtimePackage = JSON.parse(await readFile(path.join(root, sourcePath, "runtime", "package.json"), "utf8"));
  assert.equal(typeof runtimePackage.dependencies.playwright, "string");

  const copy = await mkdtemp(path.join(tmpdir(), "opensky-market-"));
  let child;
  try {
    await cp(root, copy, { recursive: true });
    const plugin = path.resolve(copy, sourcePath);
    const mcp = JSON.parse(await readFile(path.join(plugin, ".mcp.json"), "utf8"));
    const server = mcp.mcpServers.cua_repl;
    const pluginManifest = JSON.parse(await readFile(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8"));
    assert.equal(server.cwd, ".");
    assert.deepEqual(server.args, ["./launch.mjs"]);
    assert.equal(pluginManifest.mcpServers, "./.mcp.json");
    assert.notEqual(path.resolve(plugin), path.resolve(process.cwd()));
    if (process.platform === "darwin") {
      const source = path.join(plugin, "runtime", "drivers", "macos", "SkyDriver.swift");
      const binary = path.join(plugin, "runtime", "drivers", "macos", "opensky-sky-driver");
      const compiled = spawnSync("swiftc", [
        "-o", binary,
        source,
        "-framework", "Cocoa",
        "-framework", "ApplicationServices",
        "-framework", "Carbon",
        "-framework", "CoreVideo",
        "-framework", "ScreenCaptureKit",
      ], { timeout: 150_000 });
      assert.equal(compiled.status, 0, compiled.stderr?.toString() || "swiftc failed");
      assert.equal(existsSync(binary), true);
    }
    child = spawn(process.execPath, server.args, {
      cwd: plugin,
      env: { ...process.env, OPENSKY_BACKEND: "memory" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    const deadline = Date.now() + 90_000;
    while (!stdout.includes("\"js\"") && Date.now() < deadline) {
      if (child.exitCode != null) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(stderr.includes("Cannot find module"), false, stderr);
    assert.match(stdout, /"name":"js"/);
  } finally {
    child?.kill("SIGTERM");
    await rm(copy, { recursive: true, force: true });
  }
});
