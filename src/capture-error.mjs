const CAPTURE_ERROR_LIMIT = 300;
const FALLBACK_MARKER = " Fallback: ";

/**
 * Keep every Fallback reason intact. When the combined text would pass the
 * limit, shorten the original rejection instead of the reason.
 */
export function fitCaptureError(text, limit = CAPTURE_ERROR_LIMIT) {
  const value = String(text ?? "");
  if (value.length <= limit) return value;
  const at = value.indexOf(FALLBACK_MARKER);
  if (at < 0) return value.slice(0, limit);
  const suffix = value.slice(at);
  const room = Math.max(0, limit - suffix.length);
  return value.slice(0, room) + suffix;
}

/** Keep the first capture failure. A later fallback is appended, not substituted. */
export function appendCaptureError(existing, next) {
  const addition = String(next ?? "").split(/\r?\n/).join(" ").trim();
  const current = String(existing ?? "").split(/\r?\n/).join(" ").trim();
  if (!current) return addition;
  if (!addition || current.includes(addition)) return current;
  const markerAt = current.indexOf(FALLBACK_MARKER);
  const head = markerAt < 0 ? current : current.slice(0, markerAt);
  const kept = markerAt < 0 ? "" : current.slice(markerAt);
  const suffix = `${FALLBACK_MARKER}${addition}`;
  const ending = `${kept}${suffix}`;
  const room = Math.max(0, CAPTURE_ERROR_LIMIT - ending.length);
  return head.slice(0, room) + ending;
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

/** Dock, menu bar, cursor, Notification Center, and Control Center do not cover a window. */
export function isIgnoredCover(window, targetFrame) {
  const owner = String(window?.owner ?? "").trim().toLowerCase();
  const name = String(window?.name ?? "").trim().toLowerCase();
  if (owner === "dock" || name === "dock") return true;
  if (owner === "notification center" || name === "notification center") return true;
  if (owner === "control center" || owner === "controlcenter") return true;
  if (owner === "systemuiserver") return true;
  if (owner === "window server" && (name.includes("menu") || name === "cursor" || name === "menubar")) return true;
  if (owner === "windowmanager" || owner === "window manager") return true;
  // Another computer-use app's on-screen cursor overlay, matched by its owner name: it is not content.
  if (owner === "chatgpt computer use" && name === "software cursor") return true;
  const layer = Number(window?.layer ?? 0);
  const bounds = window?.frame;
  const systemOwner = owner === "" || owner === "window server" || owner === "dock"
    || owner === "notification center" || owner === "control center" || owner === "systemuiserver"
    || owner === "windowmanager" || owner === "window manager";
  if (layer >= 20 && systemOwner && bounds && targetFrame) {
    const full = bounds.width >= targetFrame.width && bounds.height >= targetFrame.height;
    if (full && framesOverlap(targetFrame, bounds)) return true;
  }
  return false;
}

/** A Stage Manager strip thumbnail is much smaller than the real window. */
export function isStageManagerThumbnail(pointW, pointH, windowW, windowH) {
  if (!(windowW >= 200) || !(windowH >= 200)) return false;
  return pointW <= 140 && pointH <= 140;
}

export const NOT_VISIBLE = "The window is not visible.";

/**
 * The on-screen size is the window's own CG or ScreenCaptureKit frame.
 * The reported size is the accessibility size the driver would return.
 * A parked strip window is not visible, and that result stays final.
 */
export function parkedWindow(onScreenW, onScreenH, reportedW, reportedH) {
  return isStageManagerThumbnail(onScreenW, onScreenH, reportedW, reportedH);
}

/**
 * AXAddToStage makes the target app front. Hand focus back only when another
 * app was front (parked by switching apps). A minimised window's app is already
 * front, and a window with AXMinimized set should stay with its app.
 */
export function undoStripFocusSteal({ minimized, targetIsFront }) {
  if (minimized) return false;
  return !targetIsFront;
}

export function settleCapture(current, next) {
  if (current && String(current.error ?? "").includes(NOT_VISIBLE)) {
    return { data: null, error: NOT_VISIBLE, width: current.width, height: current.height };
  }
  return next;
}

function considerCover(window, frame) {
  if (isIgnoredCover(window, frame)) return null;
  if (!window.frame) return "unknown";
  if (framesOverlap(frame, window.frame)) return "covered";
  return null;
}

/**
 * `above` is CGWindowListCopyWindowInfo(optionOnScreenAboveWindow, target).
 * null means that list could not be read. Any overlap in it covers the target,
 * including a same-app panel. A higher layer that overlaps also covers, even
 * when the z-order list missed it. System overlays are ignored. A missing
 * frame on a real candidate is unknown.
 */
export function windowCoverage(targetId, frame, report) {
  if (!report || report.above == null) return "unknown";
  for (const window of report.above) {
    if (window.id === targetId) continue;
    const verdict = considerCover(window, frame);
    if (verdict) return verdict;
  }
  if (report.targetLayer == null) return "unknown";
  for (const window of report.onScreen ?? []) {
    if (window.id === targetId || window.onScreen === false) continue;
    if (isIgnoredCover(window, frame)) continue;
    if (!window.frame) return "unknown";
    if (!framesOverlap(frame, window.frame)) continue;
    const layer = Number(window.layer);
    if (!Number.isFinite(layer)) return "unknown";
    if (layer > report.targetLayer) return "covered";
  }
  return "clear";
}

export function windowIsCovered(targetId, frame, report) {
  return windowCoverage(targetId, frame, report) !== "clear";
}

export function coveredCropMessage(coverage) {
  if (coverage === "covered") return "The window is covered by another window.";
  if (coverage === "unknown") return "Could not determine whether the window is covered.";
  return null;
}
