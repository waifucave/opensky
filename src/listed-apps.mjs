/** Non-running apps stay when their last-used day is inside this window of the newest one. */
export const RECENT_WINDOW_SECONDS = 4 * 86400;

/**
 * Running apps all stay. A non-running app with no last-used day stays (the
 * memory backend's unused Notes row). A dated non-running app stays only when
 * it was used within four days of the newest dated non-running app, which is
 * the cluster Podcasts, System Settings, Terminal, and Chrome for Testing
 * formed on the 23e885c verify. Older dated apps, such as a stale Safari row,
 * drop out. This is not a fixed cap.
 */
export function clusterRecent(apps, windowSeconds = RECENT_WINDOW_SECONDS) {
  const dated = apps.filter((app) => !app.isRunning && typeof app.lastUsedDate === "number");
  if (!dated.length) return apps;
  const newest = Math.max(...dated.map((app) => app.lastUsedDate));
  return apps.filter((app) => {
    if (app.isRunning || typeof app.lastUsedDate !== "number") return true;
    return newest - app.lastUsedDate <= windowSeconds;
  });
}

export function compareListedApps(a, b) {
  const running = Number(b.isRunning) - Number(a.isRunning);
  if (running) return running;
  const date = (b.lastUsedDate ?? -Infinity) - (a.lastUsedDate ?? -Infinity);
  if (date) return date;
  return (b.useCount ?? -Infinity) - (a.useCount ?? -Infinity)
    || String(a.displayName ?? "").localeCompare(String(b.displayName ?? ""));
}

export function orderListedApps(apps) {
  return clusterRecent(apps).sort(compareListedApps);
}
