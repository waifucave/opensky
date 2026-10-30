export function compareListedApps(a, b) {
  const running = Number(b.isRunning) - Number(a.isRunning);
  if (running) return running;
  const date = (b.lastUsedDate ?? -Infinity) - (a.lastUsedDate ?? -Infinity);
  if (date) return date;
  return (b.useCount ?? -Infinity) - (a.useCount ?? -Infinity)
    || String(a.displayName ?? "").localeCompare(String(b.displayName ?? ""));
}

/** Running apps first, then last-used day, then use count. Every input app stays. */
export function orderListedApps(apps) {
  return [...apps].sort(compareListedApps);
}
