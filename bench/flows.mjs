// Scripted MOSS tasks, from a js request to the last parsed reply. No driver, browser or model.
// The memory host answers each access question. The "page" is a synthetic DOM in a VM.
//   node bench/flows.mjs [--n 15]
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createMemoryAccessHost } from "../src/access.mjs";
import { BuiltinBrowser } from "../src/browser/builtin-client.mjs";
import { guideFor, mossGuide, mossJsDescription } from "../src/repl/moss.mjs";
import { createHarness } from "./harness.mjs";
import { createRun, flag, now, refuseIfBusy } from "./lib.mjs";
import { syntheticSnapshot } from "./synthetic.mjs";

refuseIfBusy();
const n = Number(flag(process.argv, "n", 15));
assert.ok(Number.isInteger(n) && n > 0);
const run = createRun("flows", { n });
const limited = Math.min(n, 5);
const guide = mossGuide(undefined, false, true, false);
for (const level of [undefined, "automatic"]) {
  run.note(level ?? "full", {
    description: mossJsDescription(level, false, true, false).length,
    guide: mossGuide(level, false, true, false).length,
  });
}
run.note("Codex guide", guideFor("codex").length);

// Run the real page functions, including ranking and the 2,000-node cap. Count JSON bytes
// of their results across the simulated broker. No layout, IPC, networking or web content.
function pageFixture(count, readyMs) {
  function element(tagName, innerText, y) {
    return {
      nodeType: 1, tagName, innerText, children: [],
      getAttribute: () => null,
      getBoundingClientRect: () => ({ x: 0, left: 0, right: 80, y, top: y, bottom: y + 20, width: 80, height: 20 }),
    };
  }
  const body = element("BODY", "", 0);
  const target = element("BUTTON", "Run report", 20);
  body.children.push(target);
  for (let i = 0; i < count; i++) {
    const row = element("DIV", "", (i + 2) * 25);
    row.children = [element("P", "Item " + i, (i + 2) * 25), element("BUTTON", "Open " + i, (i + 2) * 25)];
    for (const child of row.children) child.parentElement = row;
    body.children.push(row);
  }
  for (const row of body.children) row.parentElement = body;
  let readyAt = Infinity;
  const ready = () => now() >= readyAt;
  const context = vm.createContext({ document: { body, querySelector: (sel) => sel === "#done" && ready() ? target : null } });
  const calls = [];
  let serial = 0;
  const browser = new BuiltinBrowser({
    onRelease() {},
    async request(method, args) {
      const call = { method };
      calls.push(call);
      if (method === "create") {
        readyAt = Infinity;
        return { tab: ++serial };
      }
      if (method === "navigate") return { url: args.url };
      if (method === "close") return {};
      if (method === "cdp") {
        assert.equal(args.cdpMethod, "Input.dispatchMouseEvent");
        assert.deepEqual([args.params.x, args.params.y], [40, 30]);
        if (args.params.type === "mouseReleased") readyAt = now() + readyMs;
        return {};
      }
      assert.equal(method, "eval");
      target.innerText = ready() ? "Report ready" : "Run report";
      const result = JSON.stringify(vm.runInContext(args.expression, context));
      call.bytes = Buffer.byteLength(result);
      call.walk = args.expression.includes("collectNodes");
      return { value: JSON.parse(result) };
    },
  });
  return { calls, openBrowser: async () => browser };
}

const open = 'const app = await cua.getApp("Notes")';
const read = "await app.getAXState()";
const edit = 'await app.setValue(1, "draft")';
const screenshot = "await cua.screen.getScreenshot()";
const click = "await cua.screen.click([150, 150])";
const tab = 'const browser = await cua.browsers.get("builtin")\nconst tab = await browser.tabs.new("https://example.test/")';
const hit = 'await tab.click(INDEX)';
const wait = 'await tab.wait({ selector: "#done" })';
const check = 'nodeRepl.write((await tab.snapshot()).split("\\n").find(line => line.includes("Report ready")))\nawait tab.close()';
const captureRoot = mkdtempSync(path.join(tmpdir(), "sky-flows-"));

async function task(label, cells, { seed, page, expect, repeats = n, images = 0 } = {}) {
  const host = createMemoryAccessHost(() => "session");
  let asks = 0;
  const memoryAccess = { ask(request) { asks++; return host.ask(request); } };
  const h = await createHarness({ memoryAccess, seed, modules: false, captureRoot, openBrowser: page?.openBrowser });
  const times = cells.map(() => []);
  const totals = [];
  const initial = h.backend.snapshot("Notes").nodes;
  const counts = [];
  try {
    for (let i = -1; i < repeats; i++) {
      assert.equal((await h.reset({ "moss/session": "task" })).isError, false);
      h.backend.configure("Notes", { isRunning: true, nodes: structuredClone(initial) });
      if (page) page.calls.length = 0;
      asks = 0;
      const replies = [];
      for (const code of cells) {
        const index = code.includes("INDEX") ? replies[0].text.match(/\[(\d+)\] button "Run report"/)[1] : "";
        const r = await h.js(code.replace("INDEX", index), {}, { "moss/session": "task" });
        assert.equal(r.isError, false, r.text.slice(-300));
        replies.push(r);
      }
      assert.ok(replies[0].text.startsWith(guide));
      if (expect) assert.match(replies.at(-1).text, expect);
      const parts = replies.flatMap((r) => r.result.content).filter((part) => part.type === "image");
      assert.equal(parts.length, images);
      if (i < 0) continue;
      const sum = (fn) => replies.reduce((total, r) => total + fn(r), 0);
      totals.push(sum((r) => r.ms));
      replies.forEach((r, at) => times[at].push(r.ms));
      const sample = {
        cells: cells.length, backend: sum((r) => r.calls.length), asks,
        text: sum((r) => r.text.length) - guide.length,
        ...(images && { images, bytes: parts.reduce((total, part) => total + Buffer.from(part.data, "base64").length, 0) }),
        ...(page && { broker: page.calls.length, walks: page.calls.filter((c) => c.walk).length, pageBytes: page.calls.reduce((sum, c) => sum + (c.bytes ?? 0), 0) }),
      };
      counts.push(sample);
    }
    // Timed conditions can take a different number of polls under load.
    const ranges = Object.fromEntries(Object.keys(counts[0]).map((key) => {
      const values = counts.map((sample) => sample[key]);
      const min = Math.min(...values);
      const max = Math.max(...values);
      return [key, min === max ? min : [min, max]];
    }));
    run.row(label, totals, { counts, note: JSON.stringify(ranges) });
    if (times.length <= 10) times.forEach((samples, i) => run.row(label + " / " + (i + 1), samples));
  } finally {
    await h.close();
  }
}

try {
  // The field's number is stable in the three-element Notes fixture. Read the result before proceeding.
  await task("edit and verify", [open, edit, read], { expect: /draft/ });
  await task("edit and verify together", [open, edit + "\n" + read], { expect: /draft/ });
  await task("edit while loading", [open, edit + "\n" + read], {
    seed(raw) {
      let polls = 0;
      raw.isLoading = async () => ++polls % 4 !== 0;
    },
    repeats: limited, expect: /draft/,
  });
  await task("large list", [open, read, read], {
    seed(raw) {
      const first = syntheticSnapshot(1600);
      const next = syntheticSnapshot(1600, { changed: 0.02 });
      let at = 0;
      raw.tree = async () => at++ % 3 ? next : first;
    },
    expect: /no change/,
  });
  await task("100 separate checks", [open, ...Array(100).fill(read)], { expect: /no change/ });
  await task("screen", [screenshot, click + "\n" + screenshot, click + "\n" + screenshot], {
    images: 3,
    seed(raw) {
      raw.screen.front = "Notes";
      raw.screen.displays = [{ x: 0, y: 0, width: 1512, height: 982, main: true }];
      const bytes = new Uint8Array(300000).fill(42);
      raw.screenPicture = async () => ({ bytes, width: 1512, height: 982 });
    },
  });
  await task("large tab", [tab, hit, check], { page: pageFixture(1200, 0), expect: /Report ready/ });
  await task("tab + 500 ms sleep", [tab, hit, "await new Promise(r => setTimeout(r, 500))", check],
    { page: pageFixture(10, 120), expect: /Report ready/, repeats: limited });
  await task("tab + selector", [tab, [hit, wait, check].join("\n")],
    { page: pageFixture(10, 120), expect: /Report ready/, repeats: limited });
  const h = await createHarness();
  try {
    const queued = [];
    for (let i = 0; i < limited; i++) {
      const [a, b] = await Promise.all([
        h.js("await new Promise(r => setTimeout(r, 200))", {}, { "moss/session": "one" }),
        h.js("nodeRepl.write('done')", {}, { "moss/session": "two" }),
      ]);
      assert.ok(!a.isError && !b.isError && b.text.endsWith("done"));
      queued.push(b.ms);
    }
    run.row("second session behind a 200 ms timer", queued);
  } finally {
    await h.close();
  }
  run.save();
} finally {
  rmSync(captureRoot, { recursive: true, force: true });
}
