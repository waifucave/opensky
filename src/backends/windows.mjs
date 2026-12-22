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

export function createWindowsBackend() {
  const client = guardReady(new DriverClient("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", driverPath]), windowsNotReady);
  return createDesktopBackend({ platform: "windows", client, combo: toWindowsCombo });
}
