// What a host that ships only part of the tree relies on: MOSS mode's own files load
// nothing from src/browser, and the helper's signing arguments.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { signArgs } from "../scripts/build-helper.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Relative specifiers a module loads when it is evaluated: static imports and re-exports,
// and a Worker started from a literal URL beside it. A dynamic import() runs only on its
// own command path, so it is not followed here.
function loadedBy(file) {
  const text = readFileSync(file, "utf8");
  const found = [];
  const patterns = [
    /^\s*(?:import|export)\s[^;]*?\sfrom\s+["']([^"']+)["']/gm,
    /^\s*import\s+["']([^"']+)["']/gm,
    /new\s+Worker\(\s*new\s+URL\(\s*["']([^"']+)["']/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (match[1].startsWith(".")) found.push(path.resolve(path.dirname(file), match[1]));
    }
  }
  return found;
}

function staticGraph(entry) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...loadedBy(file));
  }
  return [...seen].map((file) => path.relative(root, file).split(path.sep).join("/"));
}

test("MOSS mode's entry loads nothing from src/browser", () => {
  const graph = staticGraph(path.join(root, "src", "cli.mjs"));
  assert.ok(graph.includes("src/cua.mjs"), "the walk reaches src/cua.mjs");
  assert.ok(graph.includes("src/chrome-profile.mjs"), "the walk reaches src/chrome-profile.mjs");
  assert.ok(graph.includes("src/repl/kernel-worker.mjs"), "the walk reaches the kernel worker");
  assert.deepEqual(graph.filter((file) => file.startsWith("src/browser/")), []);
});

test("the helper is signed with a timestamp under a real identity and without one ad hoc", () => {
  const base = { bundleId: "com.example.helper", hardened: true, keychain: null, app: "/tmp/Helper.app" };
  const real = signArgs({ ...base, sign: "Developer ID Application: Example" });
  assert.ok(real.includes("--timestamp"));
  assert.deepEqual(real.slice(-1), ["/tmp/Helper.app"]);
  assert.ok(real.includes("runtime"));
  const adhoc = signArgs({ ...base, sign: "-" });
  assert.ok(!adhoc.includes("--timestamp"));
  assert.deepEqual(adhoc, ["--force", "--sign", "-", "--identifier", "com.example.helper", "--options", "runtime", "/tmp/Helper.app"]);
});
