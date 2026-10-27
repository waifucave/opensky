import { spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stateHome } from "./paths.mjs";

export const CHROME_STORE_ORIGIN = "chrome-extension://flfkppajaamjgfmdljlklfdffkdcmicc/";
export const EDGE_STORE_ORIGIN = "chrome-extension://bapmmpefcbjabfdfeehimdhldpjaoemd/";
export const DEV_ORIGIN = "chrome-extension://jikdcokcpbacalfeipkognejnlnobbbf/";

export const HOST_NAME = "com.opensky.browser";
export const HOST_NAME_DEV = "com.opensky.browser.dev";

/** Browser support directories under ~/Library/Application Support. */
export const MAC_BROWSER_DIRS = [
  "Google/Chrome",
  "Google/Chrome Beta",
  "Google/Chrome Dev",
  "Google/Chrome Canary",
  "Google/Chrome for Testing",
  "Google/ChromeForTesting",
  "Chromium",
  "Microsoft Edge",
  "Microsoft Edge Beta",
  "Microsoft Edge Dev",
  "Microsoft Edge Canary",
  "BraveSoftware/Brave-Browser",
  "BraveSoftware/Brave-Browser-Beta",
  "BraveSoftware/Brave-Browser-Nightly",
  "Vivaldi",
  "Vivaldi Snapshot",
  "com.operasoftware.Opera",
  "com.operasoftware.OperaGX",
  "com.operasoftware.OperaNext",
  "com.operasoftware.OperaDeveloper",
  "Arc/User Data",
];

/** Browser config directories under ~/.config. */
export const LINUX_BROWSER_DIRS = [
  "google-chrome",
  "google-chrome-beta",
  "google-chrome-unstable",
  "google-chrome-for-testing",
  "chromium",
  "microsoft-edge",
  "microsoft-edge-beta",
  "microsoft-edge-dev",
  "BraveSoftware/Brave-Browser",
  "BraveSoftware/Brave-Browser-Beta",
  "BraveSoftware/Brave-Browser-Nightly",
  "opera",
  "vivaldi",
  "vivaldi-snapshot",
];

/** HKCU parents. The manifest is registered only when the parent key already exists. */
export const WINDOWS_BROWSER_KEYS = [
  "Software\\Google\\Chrome",
  "Software\\Google\\Chrome Beta",
  "Software\\Google\\Chrome Dev",
  "Software\\Google\\Chrome Canary",
  "Software\\Chromium",
  "Software\\Microsoft\\Edge",
  "Software\\Microsoft\\Edge Beta",
  "Software\\Microsoft\\Edge Dev",
  "Software\\Microsoft\\Edge Canary",
  "Software\\BraveSoftware\\Brave-Browser",
  "Software\\Vivaldi",
  "Software\\Opera Software\\Opera Stable",
  "Software\\Opera Software\\Opera Next",
  "Software\\Opera Software\\Opera Developer",
];

export function hostName(dev) {
  return dev ? HOST_NAME_DEV : HOST_NAME;
}

export function allowedOrigins(dev) {
  const store = [CHROME_STORE_ORIGIN, EDGE_STORE_ORIGIN];
  return dev ? [...store, DEV_ORIGIN] : store;
}

export function originFromArgv(argv) {
  return argv.find((arg) => typeof arg === "string" && arg.startsWith("chrome-extension://"));
}

export function defaultScriptPath() {
  return fileURLToPath(new URL("./native-host.mjs", import.meta.url));
}

export function launcherSource({ execPath, scriptPath, dev, platform }) {
  if (platform === "win32") {
    const devLine = dev ? "set OPENSKY_BROWSER_DEV=1\r\n" : "";
    return `@echo off\r\n${devLine}${cmdQuote(execPath)} ${cmdQuote(scriptPath)} %*\r\n`;
  }
  const devLine = dev ? "export OPENSKY_BROWSER_DEV=1\n" : "";
  return `#!/bin/sh\n${devLine}exec ${shQuote(execPath)} ${shQuote(scriptPath)} "$@"\n`;
}

export function manifestDocument({ name, launcherPath, dev }) {
  return {
    name,
    description: "opensky browser host. Installing this file does not grant the extension access.",
    type: "stdio",
    path: launcherPath,
    allowed_origins: allowedOrigins(dev),
  };
}

function shQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function cmdQuote(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function manifestText(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}

function defaultRegistryExists(key) {
  const result = spawnSync("reg", ["query", `HKCU\\${key}`], { stdio: "ignore" });
  return result.status === 0;
}

function defaultRegistryWrite(subkey, value) {
  const result = spawnSync("reg", ["add", `HKCU\\${subkey}`, "/ve", "/d", value, "/f"], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || "reg add failed").trim());
  }
}

/**
 * Plan or install the native-messaging manifest for every Chromium browser
 * whose support directory (or Windows registry parent) already exists.
 * Existing manifests are replaced only when the text changed. Nothing is deleted.
 */
export async function installBrowserHost(options = {}) {
  const dev = Boolean(options.dev);
  const platform = options.platform ?? process.platform;
  const home = options.home ?? os.homedir();
  const dryRun = Boolean(options.dryRun);
  const name = hostName(dev);
  const execPath = options.execPath ?? process.execPath;
  const scriptPath = options.scriptPath ?? defaultScriptPath();
  const launcherPath = options.launcherPath ?? path.join(
    stateHome({ home, dev }),
    "host",
    platform === "win32" ? `${dev ? "opensky-browser-host-dev" : "opensky-browser-host"}.cmd` : (dev ? "opensky-browser-host-dev" : "opensky-browser-host"),
  );
  const document = manifestDocument({ name, launcherPath, dev });
  const text = manifestText(document);
  const exists = options.exists ?? existsSync;
  const targets = manifestTargets({ platform, home, name, localAppData: options.localAppData, exists, registryExists: options.registryExists });
  const result = {
    name,
    dev,
    dryRun,
    launcherPath,
    manifest: document,
    wrote: [],
    unchanged: [],
    skipped: targets.skipped,
    registry: [],
  };
  if (dryRun) {
    result.wouldWrite = targets.files;
    result.wouldRegister = targets.registry;
    return result;
  }
  await mkdir(path.dirname(launcherPath), { recursive: true });
  const source = launcherSource({ execPath, scriptPath, dev, platform });
  if (source.includes("OPENSKY_BROWSER_HOST_TEST")) {
    throw new Error("refusing to install a host launcher that disables the peer check");
  }
  await writeIfChanged(launcherPath, source);
  if (platform !== "win32") await chmod(launcherPath, 0o755);
  for (const file of targets.files) {
    await mkdir(path.dirname(file), { recursive: true });
    const changed = await writeIfChanged(file, text);
    result[changed ? "wrote" : "unchanged"].push(file);
  }
  if (platform === "win32" && targets.registry.length) {
    const registryFile = targets.files[0];
    const write = options.registryWrite ?? defaultRegistryWrite;
    for (const key of targets.registry) {
      write(`${key}\\NativeMessagingHosts\\${name}`, registryFile);
      result.registry.push(key);
    }
  }
  return result;
}

export function manifestTargets({
  platform,
  home,
  name,
  localAppData,
  exists = existsSync,
  registryExists = defaultRegistryExists,
}) {
  const files = [];
  const skipped = [];
  const registry = [];
  if (platform === "darwin") {
    for (const dir of MAC_BROWSER_DIRS) {
      const support = path.join(home, "Library", "Application Support", dir);
      const file = path.join(support, "NativeMessagingHosts", `${name}.json`);
      if (exists(support)) files.push(file);
      else skipped.push(support);
    }
  } else if (platform === "win32") {
    const root = localAppData ?? process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    const file = path.join(root, "opensky", `${name}.json`);
    let any = false;
    for (const key of WINDOWS_BROWSER_KEYS) {
      if (registryExists(key)) {
        registry.push(key);
        any = true;
      } else skipped.push(key);
    }
    if (any) files.push(file);
  } else {
    for (const dir of LINUX_BROWSER_DIRS) {
      const support = path.join(home, ".config", dir);
      const file = path.join(support, "NativeMessagingHosts", `${name}.json`);
      if (exists(support)) files.push(file);
      else skipped.push(support);
    }
  }
  return { files, skipped, registry };
}

async function writeIfChanged(file, text) {
  try {
    const current = await readFile(file, "utf8");
    if (current === text) return false;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, text);
  await rename(temporary, file);
  return true;
}
