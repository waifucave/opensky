// Shared pieces of the benchmarks: timing, statistics, one table row per benchmark, and a
// JSON result file under bench/results/ (gitignored). Runs under Node and Bun.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

export const benchDir = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(benchDir, "..");
export const resultsDir = path.join(benchDir, "results");

export const now = () => performance.now();

export function runtime() {
  if (typeof Bun !== "undefined") return { name: "bun", version: Bun.version };
  return { name: "node", version: process.versions.node };
}

export function environment() {
  return {
    runtime: runtime(),
    platform: process.platform,
    arch: process.arch,
    cpu: os.cpus()[0]?.model ?? "unknown",
    cpus: os.cpus().length,
    loadavg: os.loadavg().map((value) => Math.round(value * 100) / 100),
    at: new Date().toISOString(),
  };
}

export function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  const round = (value) => (value == null ? null : Math.round(value * 1000) / 1000);
  return {
    n: sorted.length,
    median: round(pick(0.5)),
    p90: round(pick(0.9)),
    max: round(sorted[sorted.length - 1]),
    min: round(sorted[0]),
    mean: round(sorted.reduce((sum, value) => sum + value, 0) / (sorted.length || 1)),
  };
}

/** Times `fn` n times (after `warmup` untimed runs) and returns the samples in ms. */
export async function sample(n, fn, { warmup = 0 } = {}) {
  for (let i = 0; i < warmup; i += 1) await fn(i);
  const samples = [];
  for (let i = 0; i < n; i += 1) {
    const started = now();
    await fn(i);
    samples.push(now() - started);
  }
  return samples;
}

/**
 * A benchmark run: rows print as they are added, and `save()` writes every row with the
 * environment to bench/results/<name>-<runtime>-<stamp>.json.
 */
export function createRun(name, meta = {}) {
  const rows = [];
  let header = false;
  return {
    rows,
    meta,
    row(label, samples, extra = {}) {
      const values = Array.isArray(samples) ? samples : [samples];
      const summary = stats(values);
      rows.push({ name: label, ...summary, ...extra, samples: values.map((v) => Math.round(v * 1000) / 1000) });
      if (!header) {
        console.log(`${"name".padEnd(58)} ${"N".padStart(5)} ${"median".padStart(10)} ${"p90".padStart(10)} ${"max".padStart(10)}  (ms)`);
        header = true;
      }
      const fmt = (value) => (value == null ? "-" : value.toFixed(3)).padStart(10);
      const note = extra.note ? `  ${extra.note}` : "";
      console.log(`${label.padEnd(58)} ${String(summary.n).padStart(5)} ${fmt(summary.median)} ${fmt(summary.p90)} ${fmt(summary.max)}${note}`);
      return summary;
    },
    note(label, value) {
      rows.push({ name: label, value });
      console.log(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
    },
    save() {
      mkdirSync(resultsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const file = path.join(resultsDir, `${name}-${runtime().name}-${stamp}.json`);
      writeFileSync(file, `${JSON.stringify({ name, environment: environment(), meta, rows }, null, 1)}\n`);
      console.log(`wrote ${file}`);
      return file;
    },
  };
}

/** The folder benchmarks put their fixtures and builds in: OPENSKY_BENCH_DIR, or a folder in the temp dir. */
export function workDir() {
  return process.env.OPENSKY_BENCH_DIR || path.join(os.tmpdir(), "opensky-bench");
}

/**
 * Refuse to run while the file named by OPENSKY_BENCH_BUSY_FILE exists (a machine's "busy" sign),
 * unless it is this run's own hold: its content starts with OPENSKY_BENCH_HOLD.
 */
export function refuseIfBusy() {
  const busy = process.env.OPENSKY_BENCH_BUSY_FILE;
  if (!busy || !existsSync(busy)) return;
  const hold = process.env.OPENSKY_BENCH_HOLD;
  const content = (() => { try { return readFileSync(busy, "utf8"); } catch { return ""; } })();
  if (hold && content.startsWith(hold)) return;
  console.error(`${busy} exists: the machine is busy, nothing runs.`);
  process.exit(3);
}

export function flag(argv, name, fallback = null) {
  const at = argv.indexOf(`--${name}`);
  if (at < 0) return fallback;
  const next = argv[at + 1];
  if (next == null || next.startsWith("--")) return true;
  return next;
}

/**
 * Sums the layer split over reply records from driver-client's onReply.
 * transport = round trip seen in Node minus the helper's receive-to-send time (socket or
 * pipe, plus the helper's line read and write). (b) and (c) come from the helper's `timing`.
 */
export function helperSplit(records) {
  const sum = (key) => records.reduce((total, record) => total + (record.timing?.[key] ?? 0), 0);
  const roundTrip = records.reduce((total, record) => total + record.ms, 0);
  const parse = records.reduce((total, record) => total + record.parseMs, 0);
  const inHelper = records.reduce((total, record) => {
    const t = record.timing;
    if (!t || t.sentUptime == null || t.receivedUptime == null) return total;
    return total + (t.sentUptime - t.receivedUptime) * 1000;
  }, 0);
  const encode = sum("encodeMs");
  return {
    requests: records.length,
    roundTripMs: roundTrip,
    jsParseMs: parse,
    helperMs: inHelper,
    transportMs: roundTrip - inHelper,
    // (b) the helper's own work: Swift, JSON of the reply, the JPEG encode
    helperOwnMs: sum("selfMs") + sum("parseMs") + sum("serMs") + encode,
    // (c) waiting on macOS and the target app
    axMs: sum("axMs"),
    axCalls: sum("axCalls"),
    waitMs: sum("waitMs"),
    captureMs: sum("captureMs"),
    queueMs: sum("queueMs"),
    overlapped: records.some((record) => record.timing?.overlapped === true),
    timed: records.every((record) => record.timing != null),
  };
}
