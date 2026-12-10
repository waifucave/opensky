import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const driver = process.env.OPENSKY_DRIVER;
if (!driver) {
  console.error("OPENSKY_DRIVER is required");
  process.exit(1);
}

const child = spawn(driver, [], { stdio: ["pipe", "pipe", "pipe"] });
let stderr = "";
child.stderr.on("data", (chunk) => {
  stderr += chunk.toString();
});
const pending = new Map();
let nextId = 1;
let buffer = "";
child.stdout.on("data", (chunk) => {
  buffer += chunk.toString();
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    const waiter = pending.get(message.id);
    if (!waiter) continue;
    pending.delete(message.id);
    waiter(message);
  }
});

function send(cmd, params = {}, timeoutMs = 3000) {
  const id = nextId;
  nextId += 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timed out waiting for ${cmd}\n${stderr}`));
    }, timeoutMs);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    child.stdin.write(`${JSON.stringify({ id, cmd, ...params })}\n`);
  });
}

try {
  const first = await send("overlay", { active: true });
  const second = await send("overlay", { active: false });
  assert.equal(first.ok, true, stderr);
  assert.equal(second.ok, true, stderr);
  assert.equal(first.result.main, true, stderr);
  assert.equal(second.result.main, true, stderr);
  assert.equal(stderr.includes("NSWindow should only be instantiated on the main thread"), false, stderr);
  const started = Date.now();
  const ping = await send("main_actor_ping", {}, 2000);
  const elapsed = Date.now() - started;
  assert.equal(ping.ok, true, stderr);
  assert.equal(ping.result.ok, true, stderr);
  assert.equal(ping.result.main, true, stderr);
  assert.ok(elapsed < 1000, `main actor ping took ${elapsed}ms\n${stderr}`);
  console.log("driver run loop ok");
} finally {
  child.kill("SIGKILL");
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}
