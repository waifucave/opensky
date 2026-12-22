import path from "node:path";
import { fileURLToPath } from "node:url";
import { toWindowsCombo } from "../keys.mjs";
import { createDesktopBackend } from "./desktop.mjs";
import { DriverClient } from "./driver-client.mjs";

const driverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../drivers/windows/driver.ps1");

export function createWindowsBackend() {
  const client = new DriverClient("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", driverPath]);
  return createDesktopBackend({ platform: "windows", client, combo: toWindowsCombo });
}
