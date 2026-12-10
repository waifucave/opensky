import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function chromeProfileRoots({
  home = os.homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  if (platform === "darwin") {
    const support = path.join(home, "Library", "Application Support");
    return [
      path.join(support, "Google", "Chrome"),
      path.join(support, "Google", "Chrome for Testing"),
      path.join(support, "Chromium"),
    ];
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [
      path.join(local, "Google", "Chrome", "User Data"),
      path.join(local, "Google", "Chrome for Testing", "User Data"),
      path.join(local, "Chromium", "User Data"),
    ];
  }
  const config = path.join(home, ".config");
  return [
    path.join(config, "google-chrome"),
    path.join(config, "google-chrome-for-testing"),
    path.join(config, "chromium"),
  ];
}

function profileKey(profile) {
  if (typeof profile?.last_used === "string" && profile.last_used) return profile.last_used;
  const ordered = profile?.profiles_order;
  if (Array.isArray(ordered) && typeof ordered[0] === "string" && ordered[0]) return ordered[0];
  if (profile?.info_cache?.Default) return "Default";
  return "";
}

/** Name of the Chrome profile from a Local State document. */
export function profileNameFromLocalState(state) {
  const profile = state?.profile;
  const cache = profile?.info_cache;
  if (!cache || typeof cache !== "object") return null;
  const key = profileKey(profile);
  if (!key) return null;
  const name = cache[key]?.name;
  return typeof name === "string" && name.trim() ? name : null;
}

export function readChromeProfileName(options = {}) {
  for (const root of chromeProfileRoots(options)) {
    const file = path.join(root, "Local State");
    if (!existsSync(file)) continue;
    try {
      const name = profileNameFromLocalState(JSON.parse(readFileSync(file, "utf8")));
      if (name) return name;
    } catch {
      // The next Chrome-family directory may still have a readable Local State.
    }
  }
  return null;
}
