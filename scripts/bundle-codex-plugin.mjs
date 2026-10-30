import { cp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtime = path.join(root, "plugins", "codex", "runtime");
const check = process.argv.includes("--check");

async function filesIn(dir, prefix = "") {
  const entries = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    if (entry.name === "opensky-sky-driver") continue;
    const rel = path.join(prefix, entry.name);
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await filesIn(full, rel));
    else out.push(rel);
  }
  return out.sort();
}

async function sameTree(from, to) {
  const left = await filesIn(from);
  let right = [];
  try {
    right = await filesIn(to);
  } catch {
    return false;
  }
  if (left.join("\n") !== right.join("\n")) return false;
  for (const rel of left) {
    const a = await readFile(path.join(from, rel));
    const b = await readFile(path.join(to, rel));
    if (!a.equals(b)) return false;
  }
  return true;
}

const srcOk = await sameTree(path.join(root, "src"), path.join(runtime, "src"));
let driverOk = false;
try {
  const live = await readFile(path.join(root, "drivers", "macos", "SkyDriver.swift"));
  const vendored = await readFile(path.join(runtime, "drivers", "macos", "SkyDriver.swift"));
  driverOk = live.equals(vendored);
} catch {
  driverOk = false;
}

if (check) {
  if (!srcOk || !driverOk) {
    console.error("plugins/codex/runtime is stale. Run node scripts/bundle-codex-plugin.mjs");
    process.exit(1);
  }
  process.exit(0);
}

await rm(runtime, { recursive: true, force: true });
await cp(path.join(root, "src"), path.join(runtime, "src"), { recursive: true });
await mkdir(path.join(runtime, "drivers", "macos"), { recursive: true });
await cp(
  path.join(root, "drivers", "macos", "SkyDriver.swift"),
  path.join(runtime, "drivers", "macos", "SkyDriver.swift"),
);
await stat(path.join(runtime, "src", "cli.mjs"));
console.log(`vendored runtime at ${runtime}`);
