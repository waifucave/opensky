/** Keep the first capture failure. A later fallback is appended, not substituted. */
export function appendCaptureError(existing, next) {
  const addition = String(next ?? "").split(/\r?\n/).join(" ").trim();
  const current = String(existing ?? "").split(/\r?\n/).join(" ").trim();
  if (!current) return addition;
  if (!addition || current.includes(addition)) return current;
  const combined = `${current} Fallback: ${addition}`;
  return combined.length > 300 ? combined.slice(0, 300) : combined;
}

function framesOverlap(target, other) {
  const width = Number(other?.width);
  const height = Number(other?.height);
  const targetWidth = Number(target?.width);
  const targetHeight = Number(target?.height);
  if (!(width > 0) || !(height > 0) || !(targetWidth > 0) || !(targetHeight > 0)) return false;
  const x = Number(other.x);
  const y = Number(other.y);
  const targetX = Number(target.x);
  const targetY = Number(target.y);
  return targetX < x + width && x < targetX + targetWidth && targetY < y + height && y < targetY + targetHeight;
}

/**
 * Front-to-back window list, as CGWindowList returns it.
 * A display-wide crop of the target frame is refused when an on-screen window
 * above the target intersects that frame, when that window has no readable
 * frame, or when the target itself is missing from the list.
 * Windows behind the target, off-screen windows, and windows that do not
 * overlap do not cover it.
 */
export function windowIsCovered(targetId, frame, windows) {
  let above = true;
  for (const window of windows ?? []) {
    if (window.id === targetId) {
      above = false;
      continue;
    }
    if (!above || !window.onScreen) continue;
    if (!window.frame) return true;
    if (framesOverlap(frame, window.frame)) return true;
  }
  return above;
}
