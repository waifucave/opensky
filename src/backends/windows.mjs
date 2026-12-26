import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { credentialPaths, defaultSocketPath } from "../browser/paths.mjs";
import { toWindowsCombo } from "../keys.mjs";
import { createDesktopBackend, guardReady } from "./desktop.mjs";
import { DriverClient } from "./driver-client.mjs";

const driverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../drivers/windows/driver.ps1");

/** Why apps can't be used on this computer, in one line, or null. */
export function windowsNotReady(_state, failed) {
  if (!failed) return null;
  return `Apps can't be used on this computer: OpenSky's driver did not start in Windows PowerShell (${String(failed.message).replace(/\s+/g, " ").trim().slice(0, 240)}).`;
}

/** Where the compiled driver is kept: in OpenSky's own folder, beside its browser socket, under a name that is its source's hash. Null without a source. */
export function keptDriver(folder = credentialPaths(defaultSocketPath({ platform: "win32" })).dir) {
  const source = createHash("sha256");
  try {
    for (const file of ["driver.ps1", "driver.cs"]) source.update(readFileSync(path.join(path.dirname(driverPath), file)));
  } catch { return null; }
  return path.join(folder, `windows-driver-${source.digest("hex")}.dll`);
}

export function createWindowsBackend({ kept = keptDriver(), client } = {}) {
  const driver = client ?? new DriverClient("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", driverPath, ...(kept ? ["-Kept", kept] : [])]);
  const backend = createDesktopBackend({ platform: "windows", client: guardReady(driver, windowsNotReady), combo: toWindowsCombo });
  // Once on a computer, and again after an update of OpenSky, the driver has to be compiled. It starts as soon as a host asks for the tools, so that it is
  // there, or on its way, when somebody first uses an app. Later starts are quick and wait for that use. One that fails is told to the call that needs it.
  backend.startAhead = () => { if (!kept || !existsSync(kept)) void driver.request("ping", {}, 60000).catch(() => {}); };
  return backend;
}
