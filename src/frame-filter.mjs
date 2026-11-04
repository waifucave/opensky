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
  if (typeof display === "object") {
    const scale = Number(display.timescale);
    if (!scale) return [];
    return [{ seconds: Number(display.value) / scale, kind: "cmtime" }];
  }
  const raw = Number(display);
  if (!Number.isFinite(raw)) return [];
  return [
    { seconds: raw, kind: "seconds" },
    { seconds: hostSeconds(raw, numer, denom), kind: "ticks" },
  ];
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
  if (rectChanged || scaleChanged) {
    return { accept: true, reason: rectChanged ? "rect" : "scale", clock: "", display: null, deltaMs: null };
  }
  const resolved = resolveDisplay(frame?.display, clocks);
  // No display time is not a rejection. Rect and scale already had their chance above.
  // The caller keeps waiting for a later sample.
  if (frame?.display == null) {
    return { accept: false, reason: "same", clock: "", display: null, deltaMs: null };
  }
  if (!resolved) {
    return { accept: false, reason: "clock", clock: "", display: null, deltaMs: null };
  }
  const deltaMs = (resolved.seconds - resolved.ref) * 1000;
  if (resolved.seconds > resolved.ref) {
    return { accept: true, reason: "display", clock: `${resolved.name}-${resolved.kind}`, display: resolved.seconds, deltaMs };
  }
  return { accept: false, reason: "before", clock: `${resolved.name}-${resolved.kind}`, display: resolved.seconds, deltaMs };
}

// AXMinimized wins. Otherwise a strip thumbnail (CG far smaller than the accessibility
// frame, and at least one side within the strip) is minimized too. A window whose
// accessibility frame is already the thumbnail is not, on this evidence.
export function minimizedDecision({ axMinimized, axWidth, axHeight, cgWidth, cgHeight }) {
  if (axMinimized === true) return { minimized: true, reason: "ax" };
  const axW = Number(axWidth);
  const axH = Number(axHeight);
  const cgW = cgWidth == null ? null : Number(cgWidth);
  const cgH = cgHeight == null ? null : Number(cgHeight);
  if (axW >= 200 && axH >= 200 && cgW != null && cgH != null) {
    const same = Math.abs(cgW - axW) <= 2 && Math.abs(cgH - axH) <= 2;
    if (!same && (cgW <= 200 || cgH <= 200)) return { minimized: true, reason: "strip" };
  }
  return { minimized: false, reason: "shown" };
}
