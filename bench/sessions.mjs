// Bun: warm the same MOSS MCP server with 1, 5 and 20 distinct callers. No screen.
// Each caller keeps a name. The small second call must not queue behind another's timer.
import assert from "node:assert/strict";
import { createHarness } from "./harness.mjs";
import { createRun, now, refuseIfBusy, stats } from "./lib.mjs";

refuseIfBusy();
const run = createRun("sessions");
const rss = () => {
  globalThis.Bun?.gc(true);
  return Math.round(process.memoryUsage().rss / 1048576 * 10) / 10;
};
const start = now();
const h = await createHarness({ modules: false });
const call = async (id, code) => {
  const r = await h.js(code, {}, { "moss/session": "bench-" + id });
  assert.equal(r.isError, false, r.text.slice(-300));
  return r;
};
try {
  run.row("initialize", now() - start);
  const initial = rss();
  const cold = [];
  run.note("initial RSS MiB", initial);
  for (let i = 1; i <= 20; i++) {
    cold.push((await call(i, "const kept" + i + " = " + i)).ms);
    if (![1, 5, 20].includes(i)) continue;
    const warm = [];
    for (let j = 1; j <= i; j++) {
      const r = await call(j, "nodeRepl.write(kept" + j + ")");
      assert.equal(r.text, String(j));
      warm.push(r.ms);
    }
    const resident = rss();
    run.note(i + " callers", { rssMiB: resident, deltaMiB: +(resident - initial).toFixed(1), coldMs: stats(cold), warmMs: stats(warm) });
  }
  for (const id of [1, 2]) {
    const samples = [];
    for (let i = 0; i < 5; i++) {
      const [a, b] = await Promise.all([call(1, "await new Promise(r=>setTimeout(r,200))"), call(id, "nodeRepl.write('done')")]);
      assert.ok(a.ms >= 180);
      samples.push(b.ms);
    }
    run.row(id === 1 ? "same session" : "another session", samples);
  }
  // Artificial driver with exactly one request at a time. Only work using it should queue.
  let tail = Promise.resolve();
  const list = h.sky.backend.listApps;
  h.sky.backend.listApps = (...args) => {
    tail = tail.then(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return list(...args);
    });
    return tail;
  };
  const shared = [], independent = [];
  for (let i = 0; i < 5; i++) {
    const [, b, c] = await Promise.all([call(1, "await cua.listApps()"), call(2, "await cua.listApps()"), call(3, "nodeRepl.write('done')")]);
    shared.push(b.ms);
    independent.push(c.ms);
  }
  run.row("second 80 ms request on serial driver", shared);
  run.row("JS during the two requests", independent);
  if (typeof h.session.size === "number") {
    const short = await createHarness({ modules: false, idleMs: 100 });
    try {
      const meta = { "moss/session": "quiet" };
      assert.equal((await short.js("const name = 1", {}, meta)).isError, false);
      const start = now();
      while (short.session.size && now() - start < 2000) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(short.session.size, 0);
      const again = await short.js("nodeRepl.write(typeof name)", {}, meta);
      assert.match(again.text, /undefined$/);
      run.row("first call after idle retirement", again.ms);
    } finally { await short.close(); }
  }
  run.save();
} finally {
  await h.close();
}
