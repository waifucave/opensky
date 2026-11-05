// Decision for "has this SCK frame moved past the pre-unpark picture?"
// Status values match SCFrameStatus: 0 complete, 1 idle, 2 blank, 3 suspended, 4 started, 5 stopped.
// displayRaw is either mach-absolute ticks, already-seconds, or a CMTime { value, timescale }.
// addMach / addUptime are seconds. The display value is matched to whichever of those clocks
// it actually belongs to; a tick count is not compared with uptime.

export function hostSeconds(ticks, numer, denom) {
  return (Number(ticks) * Number(numer)) / Number(denom) / 1e9;
}

export function displayCandidates(display, timebase) {
  if (display == null) return [];
  const numer = timebase?.numer ?? 1;
  const denom = timebase?.denom ?? 1;
  const fromRaw = (raw) => [
    { seconds: raw, kind: "seconds" },
    { seconds: hostSeconds(raw, numer, denom), kind: "ticks" },
    { seconds: raw / 1e9, kind: "ns" },
  ];
  if (typeof display === "object") {
    const scale = Number(display.timescale);
    const value = Number(display.value);
    if (!Number.isFinite(value)) return [];
    const out = fromRaw(value);
    if (scale) out.unshift({ seconds: value / scale, kind: "cmtime" });
    return out;
  }
  const raw = Number(display);
  if (!Number.isFinite(raw)) return [];
  return fromRaw(raw);
}

// Pick the reading that sits on addMach or addUptime. 30s is the same-clock test,
// not a wait. A tick count interpreted as seconds is hours away from either clock.
export function resolveDisplay(display, clocks) {
  let best = null;
  for (const candidate of displayCandidates(display, clocks)) {
    for (const [name, ref] of [["mach", clocks.addMach], ["uptime", clocks.addUptime]]) {
      if (ref == null || !Number.isFinite(ref)) continue;
      const delta = Math.abs(candidate.seconds - ref);
      if (best == null || delta < best.delta) {
        best = { seconds: candidate.seconds, ref, name, kind: candidate.kind, delta };
      }
    }
  }
  if (!best || best.delta > 30) return null;
  return best;
}

export function frameShowsMotion(frame, baseline, clocks) {
  const status = frame?.status;
  if (status != null && Number(status) !== 0) {
    return { accept: false, reason: "status", clock: "", display: null, deltaMs: null };
  }
  const width = frame?.width;
  const height = frame?.height;
  const rectChanged = baseline?.width != null && baseline?.height != null && width != null && height != null
    && (Math.abs(width - baseline.width) > 1 || Math.abs(height - baseline.height) > 1);
  const scaleChanged = baseline?.scale != null && frame?.scale != null && Math.abs(frame.scale - baseline.scale) > 0.01;
  const cgChanged = baseline?.cgWidth != null && baseline?.cgHeight != null
    && frame?.cgWidth != null && frame?.cgHeight != null
    && (Math.abs(frame.cgWidth - baseline.cgWidth) > 1 || Math.abs(frame.cgHeight - baseline.cgHeight) > 1);
  if (cgChanged) return { accept: true, reason: "cg", clock: "", display: null, deltaMs: null };
  if (rectChanged || scaleChanged) {
    return { accept: true, reason: rectChanged ? "rect" : "scale", clock: "", display: null, deltaMs: null };
  }
  // A timestamp after AXAddToStage is not motion. The on-screen size has to change.
  return { accept: false, reason: "same", clock: "", display: null, deltaMs: null };
}

function verdictFor(display, clocks, source) {
  if (display == null) return null;
  const resolved = resolveDisplay(display, clocks);
  if (!resolved) return null;
  const deltaMs = (resolved.seconds - resolved.ref) * 1000;
  const clock = `${resolved.name}-${resolved.kind}`;
  if (resolved.seconds > resolved.ref) {
    return { accept: true, reason: "display", clock, source, display: resolved.seconds, deltaMs };
  }
  return { accept: false, reason: "before", clock, source, display: resolved.seconds, deltaMs };
}

function stripTile(axW, axH, cgW, cgH) {
  if (!(axW >= 200 && axH >= 200) || cgW == null || cgH == null || !(cgW > 0 && cgH > 0)) return false;
  const same = Math.abs(cgW - axW) <= 2 && Math.abs(cgH - axH) <= 2;
  return !same && (cgW <= 200 || cgH <= 200);
}

// A hidden app is not minimized. Off-screen means minimized only when the app is showing.
// An on-screen Stage Manager tile is parked.
export function minimizedDecision({
  axMinimized, inDock, slsMinimized, onScreen, appHidden, axWidth, axHeight, cgWidth, cgHeight,
}) {
  if (appHidden === true) return { minimized: false, reason: "hidden" };
  if (axMinimized === true) return { minimized: true, reason: "ax" };
  if (inDock === true) return { minimized: true, reason: "dock" };
  if (slsMinimized === true) return { minimized: true, reason: "sls" };
  if (onScreen === false) return { minimized: true, reason: "offscreen" };
  const axW = Number(axWidth);
  const axH = Number(axHeight);
  const cgW = cgWidth == null ? null : Number(cgWidth);
  const cgH = cgHeight == null ? null : Number(cgHeight);
  if (stripTile(axW, axH, cgW, cgH)) return { minimized: false, reason: "parked" };
  return { minimized: false, reason: "shown" };
}
