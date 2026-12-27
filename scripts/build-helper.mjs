// Builds "OpenSky Helper.app": the macOS helper as its own app, so macOS gives it its
// own Accessibility and Screen Recording identity.
//   node scripts/build-helper.mjs [--dev] [--out <dir>] [--sign <identity|->] [--keychain <file>] [--no-hardened]
//                                 [--bundle-id <id> --name <shown name>] [--no-timestamp]
// A test build with an id and name of its own has permissions of its own: it never shares those of another build.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const HELPER_BUNDLE_ID = "com.waifucave.opensky.helper";
export const HELPER_DEV_BUNDLE_ID = "com.waifucave.opensky.helper.dev";
/** Its icon (assets/logo/make.mjs makes it). A copy of the sources without it builds a helper without one. */
export const HELPER_ICON = path.join(root, "assets", "logo", "helper.icns");

export function parseArgs(argv) {
  const options = { dev: false, out: path.join(root, "build"), sign: "-", keychain: null, hardened: true, bundleId: null, name: null, timestamp: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[i];
    };
    if (arg === "--dev") options.dev = true;
    else if (arg === "--out") options.out = path.resolve(value());
    else if (arg === "--sign") options.sign = value();
    else if (arg === "--keychain") options.keychain = path.resolve(value());
    else if (arg === "--hardened") options.hardened = true;
    else if (arg === "--no-hardened") options.hardened = false;
    else if (arg === "--bundle-id") options.bundleId = value();
    else if (arg === "--name") options.name = value();
    else if (arg === "--no-timestamp") options.timestamp = false;
    else throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

export function infoPlist({ bundleId, name, version, icon = false }) {
  const esc = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>${esc(bundleId)}</string>
  <key>CFBundleName</key><string>${esc(name)}</string>
  <key>CFBundleDisplayName</key><string>${esc(name)}</string>
  <key>CFBundleExecutable</key><string>opensky-helper</string>${icon ? "\n  <key>CFBundleIconFile</key><string>icon</string>" : ""}
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleShortVersionString</key><string>${esc(version)}</string>
  <key>CFBundleVersion</key><string>${esc(version)}</string>
  <key>LSUIElement</key><true/>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
</dict>
</plist>
`;
}

// A real identity gets a secure timestamp, which notarization requires. An ad hoc
// signature ("-") carries no timestamp: codesign accepts the flag there and records none.
export function signArgs({ sign, bundleId, hardened, keychain, app, timestamp = true }) {
  const args = ["--force", "--sign", sign, "--identifier", bundleId];
  if (hardened) args.push("--options", "runtime");
  if (sign !== "-") args.push(timestamp ? "--timestamp" : "--timestamp=none");
  if (keychain) args.push("--keychain", keychain);
  args.push(app);
  return args;
}

function run(command, args, { capture = false } = {}) {
  const result = spawnSync(command, args, { stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", 2, 2], encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} failed (${result.status})${capture ? `: ${result.stderr}` : ""}`);
  }
  return result;
}

export function buildHelper(options) {
  if (process.platform !== "darwin") throw new Error("OpenSky Helper.app is built on macOS");
  const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
  const bundleId = options.bundleId ?? (options.dev ? HELPER_DEV_BUNDLE_ID : HELPER_BUNDLE_ID);
  const name = options.name ?? (options.dev ? "OpenSky Helper Dev" : "OpenSky Helper");
  const app = path.join(options.out, `${options.name ?? "OpenSky Helper"}.app`);
  rmSync(app, { recursive: true, force: true });
  mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
  const binary = path.join(app, "Contents", "MacOS", "opensky-helper");
  run("swiftc", [
    "-O", "-o", binary,
    path.join(root, "drivers", "macos", "SkyDriver.swift"),
    "-framework", "Cocoa",
    "-framework", "ApplicationServices",
    "-framework", "Carbon",
    "-framework", "CoreVideo",
    "-framework", "ScreenCaptureKit",
  ]);
  const icon = existsSync(HELPER_ICON);
  if (icon) {
    mkdirSync(path.join(app, "Contents", "Resources"));
    copyFileSync(HELPER_ICON, path.join(app, "Contents", "Resources", "icon.icns"));
  }
  writeFileSync(path.join(app, "Contents", "Info.plist"), infoPlist({ bundleId, name, version, icon }));
  run("codesign", signArgs({ sign: options.sign, bundleId, hardened: options.hardened, keychain: options.keychain, app, timestamp: options.timestamp }));
  const requirement = run("codesign", ["-d", "-r-", app], { capture: true });
  console.log(`built ${app}`);
  console.log(`bundle id ${bundleId}`);
  console.log((requirement.stdout + requirement.stderr).trim());
  return { app, binary, bundleId };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    buildHelper(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
