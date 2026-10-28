import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "drivers/macos/SkyDriver.swift");

if (process.platform !== "darwin") {
  console.log("SkyDriver.swift is compiled on macOS. This platform skipped swiftc.");
  process.exit(0);
}

const out = path.join(mkdtempSync(path.join(tmpdir(), "opensky-swift-")), "opensky-sky-driver");
const result = spawnSync("swiftc", [
  "-o",
  out,
  source,
  "-framework",
  "Cocoa",
  "-framework",
  "ApplicationServices",
  "-framework",
  "Carbon",
  "-framework",
  "CoreVideo",
  "-framework",
  "ScreenCaptureKit",
], { stdio: "inherit" });

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
