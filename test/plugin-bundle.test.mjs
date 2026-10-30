import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

test("the bundled plugin serves tools/list from a copied folder", async () => {
  const built = spawnSync(process.execPath, ["scripts/bundle-codex-plugin.mjs"], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const copy = await mkdtemp(path.join(tmpdir(), "opensky-plugin-"));
  const plugin = path.join(copy, "plugin");
  await cp(path.resolve("build/codex-plugin"), plugin, { recursive: true });
  const child = spawn(process.execPath, ["launch.mjs"], {
    cwd: plugin,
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
  child.kill("SIGTERM");
  await rm(copy, { recursive: true, force: true });
  assert.equal(stderr.includes("Cannot find module"), false, stderr);
  assert.match(stdout, /"name":"js"/);
});
