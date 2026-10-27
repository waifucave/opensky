import { SkyError } from "../errors.mjs";
import { createLinuxBackend } from "./linux.mjs";
import { createMacosBackend } from "./macos.mjs";
import { createMemoryBackend } from "./memory.mjs";
import { createWindowsBackend } from "./windows.mjs";

export function defaultBackendName() {
  if (process.env.OPENSKY_BACKEND) return process.env.OPENSKY_BACKEND;
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

export async function createBackend(options = {}) {
  const name = options.backendName ?? defaultBackendName();
  if (name === "memory") return createMemoryBackend();
  if (name === "linux") return createLinuxBackend();
  if (name === "macos" || name === "mac") return createMacosBackend(options);
  if (name === "windows") return createWindowsBackend(options);
  if (name === "browser") {
    throw new SkyError(
      "use_browser_runtime",
      "Browser control uses setupBrowserRuntime(), not the desktop sky backend",
    );
  }
  throw new SkyError("unsupported_platform", `No desktop backend named ${name}`);
}
