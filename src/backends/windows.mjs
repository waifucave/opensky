import path from "node:path";
import { fileURLToPath } from "node:url";
import { toWindowsCombo } from "../keys.mjs";
import { createDesktopBackend, guardReady } from "./desktop.mjs";
import { DriverClient } from "./driver-client.mjs";

const driverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../drivers/windows/driver.ps1");

/** Why apps can't be used on this computer, in one line, or null. */
export function windowsNotReady(_state, failed) {
  if (!failed) return null;
  return `Apps can't be used on this computer: OpenSky's driver did not start in Windows PowerShell (${String(failed.message).replace(/\s+/g, " ").trim().slice(0, 240)}).`;
}

export function createWindowsBackend({ client = new DriverClient("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", driverPath]) } = {}) {
  const start = client.request.bind(client);
  const guarded = guardReady(client, windowsNotReady).request;
  let used = false;
  client.request = (...args) => { used = true; return guarded(...args); };
  const backend = createDesktopBackend({ platform: "windows", client, combo: toWindowsCombo });
  // The first start since the computer was turned on takes many times as long as the next, whose files Windows still holds in memory. So one is made
  // when a host asks for the tools, once. A call that comes meanwhile uses that driver; else it ends, and nothing runs that nobody uses.
  let ahead = false;
  backend.startAhead = async () => {
    if (ahead || used) return;
    ahead = true;
    // (One that fails is told to the call that needs an app, by its own start.)
    await start("ping", {}, 60000).catch(() => {});
    if (!used) await client.close();
  };
  return backend;
}
