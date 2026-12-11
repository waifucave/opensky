function identityEqual(cached, element) {
  if (!element || element.role !== cached.role) return false;
  if (cached.identifier) return element.identifier === cached.identifier;
  if (cached.name) return element.name === cached.name && (element.subrole ?? "") === (cached.subrole ?? "");
  return true;
}

/**
 * An action index refers to the last get_app_state list. A later rebuild can
 * insert a title or focus row and shift that index, so the cached element wins
 * while it is alive, and otherwise the same role and name are looked up again.
 * When neither is there the window changed, and null is returned: whatever now
 * sits at that index may be a different control.
 */
export function resolveCachedElement(published, fresh, index) {
  const item = published?.[index];
  if (!item) return fresh?.[index] ?? null;
  if (item.alive && item.role) return { ...item, fromCache: true };
  const matches = (fresh ?? []).filter((element) => identityEqual(item, element));
  if (!matches.length) return null;
  matches.sort((a, b) => Math.abs(a.index - index) - Math.abs(b.index - index));
  return matches[0];
}
