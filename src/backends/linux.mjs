import path from "node:path";
import { fileURLToPath } from "node:url";
import { toXdotoolCombo } from "../keys.mjs";
import { createDesktopBackend, guardReady } from "./desktop.mjs";
import { DriverClient } from "./driver-client.mjs";

const driverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../drivers/linux/driver.py");

/** Why apps can't be used in this session, in one line, or null. */
export function linuxNotReady(state, failed) {
  if (failed?.code === "driver_missing") return "Apps can't be used on this computer yet: OpenSky needs Python 3 (python3).";
  if (failed) return `Apps can't be used on this computer: OpenSky's driver did not start (${String(failed.message).split("\n").pop().slice(0, 200)}).`;
  if (state.atspi !== true) return "Apps can't be used on this computer yet: OpenSky needs the desktop's accessibility interface for Python. On Debian and Ubuntu: python3-gi and gir1.2-atspi-2.0; on Fedora: python3-gobject and at-spi2-core.";
  if (!state.display && state.waylandOnly !== true) return "Apps can't be used here: this session has no desktop.";
  return null;
}

export function createLinuxBackend() {
  const client = guardReady(new DriverClient("python3", ["-u", driverPath]), linuxNotReady);
  return createDesktopBackend({ platform: "linux", client, combo: toXdotoolCombo });
}
