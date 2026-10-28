/** Keep the first capture failure. A later fallback is appended, not substituted. */
export function appendCaptureError(existing, next) {
  const addition = String(next ?? "").split(/\r?\n/).join(" ").trim();
  const current = String(existing ?? "").split(/\r?\n/).join(" ").trim();
  if (!current) return addition;
  if (!addition || current.includes(addition)) return current;
  const combined = `${current} Fallback: ${addition}`;
  return combined.length > 300 ? combined.slice(0, 300) : combined;
}
