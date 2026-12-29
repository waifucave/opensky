/**
 * An action index refers to the last get_app_state list, and means the element that list had there for
 * as long as it is alive with the same role. Once it is gone the window changed, and null is returned: a
 * like one, or whatever now sits at that index, may be a different control. (The rule the macOS helper
 * follows in `resolveIndexed`.)
 */
export function resolveCachedElement(published, fresh, index) {
  const item = published?.[index];
  if (!item) return fresh?.[index] ?? null;
  return item.alive && item.role ? { ...item, fromCache: true } : null;
}
