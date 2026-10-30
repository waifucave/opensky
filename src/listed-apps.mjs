export function compareListedApps(a, b) {
  const running = Number(b.isRunning) - Number(a.isRunning);
  if (running) return running;
  const date = (b.lastUsedDate ?? -Infinity) - (a.lastUsedDate ?? -Infinity);
  if (date) return date;
  return (b.useCount ?? -Infinity) - (a.useCount ?? -Infinity)
    || String(a.displayName ?? "").localeCompare(String(b.displayName ?? ""));
}

/** Browsers the reference leaves out of the non-running list. Google Chrome is not in this set. */
export const BROWSER_BUNDLE_IDS = new Set([
  "com.apple.safari",
  "org.mozilla.firefox",
  "com.microsoft.edgemac",
  "com.brave.browser",
  "com.operasoftware.opera",
  "com.vivaldi.vivaldi",
  "company.thebrowser.browser",
  "org.chromium.chromium",
  "com.google.chrome.canary",
  "com.google.chrome.dev",
  "com.google.chrome.beta",
]);

export function isOmittedNonRunning(app) {
  if (app?.isRunning) return false;
  const id = String(app?.id ?? "").toLowerCase();
  if (BROWSER_BUNDLE_IDS.has(id)) return true;
  const path = String(app?.path ?? "");
  if (path.includes("/System/Library/CoreServices/")) return true;
  if (path.includes("/System/Library/PrivateFrameworks/")) return true;
  return false;
}

/** Running apps first, then last-used day, then use count. */
export function orderListedApps(apps) {
  return [...apps].sort(compareListedApps);
}
