// Builds the helper for benchmarks under its own bundle id, com.waifucave.opensky.helper.bench,
// so a benchmark build never shares an identity (or its privacy grants) with a granted
// `.dev` or release build on the same Mac. Ad-hoc signed.
//   node bench/build-bench-helper.mjs --out <dir>
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildHelper, infoPlist } from "../scripts/build-helper.mjs";
import { flag, repoRoot } from "./lib.mjs";

export const BENCH_BUNDLE_ID = "com.waifucave.opensky.helper.bench";

const out = flag(process.argv.slice(2), "out", null);
if (!out) {
  console.error("--out <dir> is required");
  process.exit(2);
}
const { app } = buildHelper({ dev: true, out: path.resolve(String(out)), sign: "-", keychain: null, hardened: true });
const version = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
writeFileSync(path.join(app, "Contents", "Info.plist"), infoPlist({ bundleId: BENCH_BUNDLE_ID, name: "OpenSky Helper Bench", version }));
const signed = spawnSync("codesign", ["--force", "--sign", "-", "--identifier", BENCH_BUNDLE_ID, "--options", "runtime", app], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
if (signed.status !== 0) {
  console.error(`codesign failed: ${signed.stderr}`);
  process.exit(1);
}
const plist = spawnSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", path.join(app, "Contents", "Info.plist")], { encoding: "utf8" });
console.log(`bench build ${app}: bundle id ${plist.stdout.trim()}`);
