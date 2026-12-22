import path from "node:path";
import { fileURLToPath } from "node:url";
import { toXdotoolCombo } from "../keys.mjs";
import { createDesktopBackend } from "./desktop.mjs";
import { DriverClient } from "./driver-client.mjs";

const driverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../drivers/linux/driver.py");

export function createLinuxBackend() {
  const client = new DriverClient("python3", ["-u", driverPath]);
  return createDesktopBackend({ platform: "linux", client, combo: toXdotoolCombo });
}
