// Real MCP framing and workers, no desktop. Gates keep operations in flight until
// the independent session has actually answered, rather than assuming a start delay.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ACCESS_META } from "../src/access.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { Sky } from "../src/sky.mjs";
import { calls } from "../src/call-context.mjs";
import { BuiltinBrowser } from "../src/browser/builtin-client.mjs";
import { DriverClient, SocketClient, stopActs } from "../src/backends/driver-client.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function gate() {
  let open;
  const wait = new Promise((resolve) => { open = resolve; });
  return { wait, open };
}

async function using(run, { answer, idleMs, openBrowser, backend = createMemoryBackend() } = {}) {
  const sky = new Sky(backend);
  const input = new PassThrough();
  const output = new PassThrough();
  const cards = [];
  const replies = new Map();
  const send = (message) => input.write(encodeMessage({ jsonrpc: "2.0", ...message }));
  output.on("data", createFrameParser(async (message) => {
    if (message.method === "elicitation/create") {
      const card = message.params._meta[ACCESS_META];
      cards.push(card);
      send({ id: message.id, result: { action: answer ? await answer(card) : "accept" } });
    } else {
      replies.get(message.id)?.(message);
      replies.delete(message.id);
    }
  }));
  const server = await attachMcp({ input, output, sky, host: "moss", modules: false, idleMs, openBrowser });
  let seq = 100;
  const request = (method, params) => {
    const id = ++seq;
    const result = new Promise((resolve) => replies.set(id, resolve));
    send({ id, method, params });
    return { id, result };
  };
  const start = (session, code, options = {}) => {
    const { id, result } = request("tools/call", {
      name: "js", arguments: { code, ...options }, _meta: { "moss/session": session },
    });
    const done = result.then(({ result, error }) => ({
      failed: Boolean(error || result?.isError),
      text: error?.message ?? result.content.map((item) => item.text ?? "").join(""),
      images: result?.content.filter((item) => item.type === "image").length,
    }));
    return { id, done, stop: () => send({ method: "notifications/cancelled", params: { requestId: id } }) };
  };
  const js = (...args) => start(...args).done;
  const reset = (key) => request("tools/call", { name: "js_reset", arguments: {}, _meta: { "moss/session": key } }).result;
  await request("initialize", { capabilities: { experimental: { [ACCESS_META]: { version: 1 } } } }).result;
  try {
    await run({ sky, backend, js, start, reset, cards, server });
  } finally {
    await server.shutdown();
  }
}

const options = { timeout: 10_000 };

test("a worker error restarts only its owner and the next call gets a guide", options, () => using(async ({ js }) => {
  await js("B", 'const kept = "still here"');
  await js("A", "const lost = 1");
  const crash = await js("A", "setTimeout(() => { throw new Error('test worker exit') }, 1); await new Promise(() => {})");
  assert.equal(crash.failed, true);
  assert.match(crash.text, /test worker exit|script runtime exited/);
  assert.equal((await js("B", "nodeRepl.write(kept)")).text, "still here");
  const next = await js("A", "nodeRepl.write(typeof lost)");
  assert.match(next.text, /Steps that need the user/);
  assert.match(next.text, /undefined$/);
}));

test("Stop picks only that call's requests in both shared driver transports", async () => {
  for (const client of [new DriverClient("unused"), new SocketClient({ socketPath: "unused" })]) {
    const sent = [];
    const io = { write(line) { sent.push(JSON.parse(line)); } };
    if (client instanceof DriverClient) client.child = { stdin: io };
    else client.socket = { pendingOwn: new Map(), ...io };
    const a = {}, b = {};
    const first = calls.run(a, () => client.request("screen_input"));
    const other = calls.run(b, () => client.request("type_text"));
    await Promise.resolve();
    a.stopped = true;
    const stopped = calls.run(a, () => stopActs(client));
    await Promise.resolve();
    assert.deepEqual(sent.map((m) => m.cmd), ["screen_input", "type_text", "stop_act"]);
    assert.deepEqual(sent[2].acts, [sent[0].id]);
    for (const row of client.waiting().values()) row.resolve({});
    await Promise.all([first, other, stopped]);
    await assert.rejects(() => calls.run(a, () => client.request("click")), /stopped/);
    assert.equal(sent.length, 3);
  }
});

test("a loop, queued Stop, running Stop, timeout and reset all leave the other worker and its handles alone", options, async () => {
  const entered = gate();
  await using(async ({ js, start, reset, backend, cards }) => {
    const opened = await js("B", 'const app = await cua.getApp("Notes")\nconst kept = "B"');
    assert.match(opened.text, /Steps that need the user/);
    const spinning = start("A", 'const kept = "A"\nawait cua.listApps(); while(true) {}');
    await entered.wait;
    const queued = start("A", 'await cua.getApp("Notes")');
    queued.stop();
    const other = await js("B", 'nodeRepl.write(kept + ":" + nodeRepl.requestMeta["moss/session"]); await app.typeText("b")');
    assert.equal(other.text, "B:B");
    const after = js("A", 'nodeRepl.write(typeof kept)');
    spinning.stop();
    assert.match((await after).text, /undefined$/);
    assert.deepEqual(cards.map((c) => c.session), ["B", "B"]);
    assert.equal(backend.events.filter((e) => e.type === "type").length, 1);
    const timeout = await js("A", "await new Promise(()=>{})", { timeout_ms: 60 });
    assert.match(timeout.text, /timed out/);
    await reset("A");
    assert.equal((await js("B", 'nodeRepl.write(kept); await app.typeText("again")')).text, "B");
  }, { backend: { ...createMemoryBackend(), async listApps() { entered.open(); return []; } } });
});

test("one session queues its own requests and another session's card has its own clock and answer", options, async () => {
  const asked = gate(), release = gate();
  const answer = (card) => {
    if (card.session === "A") {
      asked.open();
      return release.wait;
    }
    return "accept";
  };
  await using(async ({ js, cards }) => {
    const first = js("A", 'const line = "first"\nawait cua.getApp("Notes")', { timeout_ms: 100 });
    await asked.wait;
    const same = js("A", "nodeRepl.write(line)");
    const other = await js("B", 'const line = "second"\nawait cua.getApp("Notes")');
    assert.equal(other.failed, false, other.text);
    assert.match(other.text, /Steps that need the user/);
    assert.equal((await js("B", "nodeRepl.write(line)")).text, "second");
    await pause(120);
    release.open("accept");
    assert.equal((await first).failed, false);
    assert.equal((await same).text, "first");
    assert.deepEqual(cards.map((c) => [c.session, c.action]), [["A", "get_app_state"], ["B", "get_app_state"]]);
  }, { answer });
});

test("screen ownership lasts through script waits and a competing bot is told who has it without a card", options, async () => {
  const entered = gate(), release = gate();
  const backend = createMemoryBackend();
  backend.listApps = async () => { entered.open(); await release.wait; return []; };
  await using(async ({ js, cards }) => {
    const a = js("one", 'const pic = await cua.screen.getScreenshot({area:[2,4,50,40],lock:true}); await cua.listApps(); await cua.screen.click([10,12,pic.view])');
    await entered.wait;
    const busy = await js("two", "await cua.screen.getScreenshot()");
    assert.equal(busy.failed, true);
    assert.match(busy.text, /Session "one" is using the screen\. Try again later\./);
    assert.equal(busy.images, 0);
    assert.deepEqual(cards.map((c) => c.session), ["one"]);
    assert.equal((await js("two", "nodeRepl.write('free')")).text, "free");
    release.open();
    assert.equal((await a).failed, false);
    const b = await js("two", "await cua.screen.getScreenshot(); await cua.screen.click([10,12])");
    assert.equal(b.failed, false, b.text);
    assert.match(b.text, /Whole display/);
    assert.match((await js("one", "await cua.screen.getScreenshot()")).text, /Area .* locked/);
    assert.deepEqual(backend.events.filter((e) => e.type === "screen").map((e) => [e.x, e.y]), [[12,16],[10,12]]);
  }, { backend });
});

test("a stopped screen owner lets the next session in without using a late answer", options, async () => {
  const asked = gate(), reply = gate();
  await using(async ({ js, start, backend }) => {
    const a = start("A", "await cua.screen.getScreenshot(); await cua.screen.click([3,5])");
    await asked.wait;
    a.stop();
    await js("A", "0");
    assert.equal((await js("B", "await cua.screen.getScreenshot()")).images, 1);
    reply.open("accept");
    assert.equal(backend.events.some((e) => e.type === "screen"), false);
  }, { answer: (card) => { if (card.session !== "A") return "accept"; asked.open(); return reply.wait; } });
});

test("an interrupted paste restores before the next paste and a third session cannot release a held key", options, async () => {
  const down = gate(), up = gate(), approved = gate();
  const backend = createMemoryBackend();
  backend.pressKey = async () => { down.open(); await up.wait; };
  backend.stopActs = async () => up.open();
  const answer = (card) => { if (card.session === "B") approved.open(); return "accept"; };
  await using(async ({ js, start }) => {
    const a = start("A", 'const app = await cua.getApp("Notes"); await app.paste("alpha",{format:"text"})');
    await down.wait;
    const b = js("B", 'await cua.screen.paste("beta",{format:"text"})');
    await approved.wait;
    await js("C", "nodeRepl.write(3)");
    assert.equal((await backend.clipboardGet()).text, "alpha");
    assert.equal(backend.events.filter((e) => e.type === "release_keys").length, 0);
    a.stop();
    assert.equal((await b).failed, false);
    assert.deepEqual(backend.events.filter((e) => e.type === "clipboard").map((e) => e.text),
      ["alpha", "original-clipboard", "beta", "original-clipboard"]);
    assert.equal((await backend.clipboardGet()).text, "original-clipboard");
  }, { backend, answer });
});

test("same-app operations stay ordered across aliases and a second app proceeds during the first", options, async () => {
  const backend = createMemoryBackend(), other = createMemoryBackend();
  other.configure("Notes", { id: "org.test.Editor", displayName: "Editor", path: "/Editor", pid: 500 });
  const forApp = (q) => ["org.test.Editor", "Editor"].includes(q?.id ?? q) ? other : null;
  for (const method of ["ensureApp", "identifyApp", "tree", "appTerminated"]) {
    const base = backend[method];
    backend[method] = (q, ...args) => forApp(q) ? other[method](q, ...args) : base(q, ...args);
  }
  const down = gate(), up = gate(), secondCard = gate();
  const type = backend.typeText;
  backend.typeText = async (args) => {
    if (forApp(args.app)) return other.typeText(args);
    down.open();
    await up.wait;
    return type(args);
  };
  const answer = (card) => { if (card.session === "B") secondCard.open(); return "accept"; };
  await using(async ({ js }) => {
    const a = js("A", 'const app = await cua.getApp("Notes"); await app.typeText("alpha")');
    await down.wait;
    const b = js("B", 'const app = await cua.getApp("com.opensky.Notes")');
    await secondCard.wait;
    const independent = await js("C", 'const app = await cua.getApp("Editor"); await app.typeText("beta")');
    assert.equal(independent.failed, false, independent.text);
    assert.match(other.snapshot("Editor").nodes[1].value, /beta/);
    up.open();
    assert.equal((await a).failed, false);
    assert.match((await b).text, /alpha/);
    const stale = await js("A", "await app.click(2)");
    assert.match(stale.text, /Another session used this app/);
    assert.equal(backend.events.some((e) => e.type === "click"), false);
    assert.equal((await js("A", "await app.getAXState(); await app.click(2)")).failed, false);
    assert.equal(backend.events.filter((e) => e.type === "click").length, 1);
  }, { backend, answer });
});

test("the built-in broker gets the originating caller across overlapping tab requests", options, async () => {
  const entered = gate(), release = gate(), seen = [];
  const sessionOf = () => calls.getStore()?.session;
  const browser = new BuiltinBrowser({
    sessionOf, onRelease() {},
    async request(method) {
      const key = sessionOf();
      if (method === "create") {
        if (key === "A") { entered.open(); await release.wait; }
        seen.push([key, sessionOf()]);
        return { tab: "local", url: "about:blank", title: key };
      }
      if (method === "list") return { tabs: [{ id: "local" }] };
      if (method === "eval") return { value: [] };
      return { title: key };
    },
  });
  const code = 'const b = await cua.browsers.get("builtin")\nconst t = await b.tabs.new()';
  await using(async ({ js }) => {
    const a = js("A", code);
    await entered.wait;
    assert.equal((await js("B", code)).failed, false);
    release.open();
    assert.equal((await a).failed, false);
    for (const key of ["A","B"]) {
      const text = (await js(key, 'nodeRepl.write((await cua.listTabs()).map(t=>t.title).join())')).text;
      assert.equal(text, key);
    }
    assert.deepEqual(seen, [["B","B"],["A","A"]]);
  }, { openBrowser: async () => browser });
});

test("a quiet runtime retires and returns with a fresh guide, while an active one stays alive", options, async () => {
  const entered = gate(), finish = gate();
  const backend = createMemoryBackend();
  backend.listApps = async () => { entered.open(); await finish.wait; return []; };
  await using(async ({ js, server }) => {
    const a = js("A", 'const saved = 17; await cua.listApps()');
    await entered.wait;
    await js("B", "const saved = 42");
    assert.equal(server.session.size, 2);
    for (let i = 0; i < 100 && server.session.size > 1; i++) await pause(10);
    assert.equal(server.session.size, 1);
    const fresh = await js("B", "nodeRepl.write(typeof saved)");
    assert.match(fresh.text, /Steps that need the user/);
    assert.match(fresh.text, /undefined$/);
    finish.open();
    await a;
    assert.equal((await js("A", "nodeRepl.write(saved)")).text, "17");
  }, { backend, idleMs: 120 });
});

test("same-named pictures taken in the same millisecond never share a file or a reply", options, async () => {
  const backend = createMemoryBackend();
  const original = backend.identifyApp;
  const paths = new Set();
  backend.platform = "macos";
  backend.identifyApp = async (q) => ({ ...await original("Notes"), id: q });
  backend.ensureApp = async (q) => ({ id: q, displayName: "Editor", isRunning: true });
  const aEntered = gate(), bEntered = gate();
  backend.screenshot = async ({ app, path }) => {
    paths.add(path);
    (app.id === "a" ? aEntered : bEntered).open();
    await Promise.all([aEntered.wait, bEntered.wait]);
    return { bytes: Buffer.from(app.id), width: 1, height: 1 };
  };
  await using(async ({ js, sky }) => {
    sky.now = () => 1;
    const run = (key) => js(key, 'const app = await cua.getApp("' + key + '"); nodeRepl.write((await app.getScreenshot({emit:false})).toString())');
    backend.tree = async () => backend.snapshot("Notes");
    const [a, b] = await Promise.all([run("a"), run("b")]);
    assert.equal(a.failed, false, a.text);
    assert.equal(b.failed, false, b.text);
    assert.equal(paths.size, 2);
    assert.match(a.text, /a$/);
    assert.match(b.text, /b$/);
    assert.equal(a.images + b.images, 0);
  }, { backend });
});

test("a stopped same-app waiter never acts after the active operation ends", options, async () => {
  const backend = createMemoryBackend();
  const down = gate(), up = gate(), asked = gate();
  backend.click = async () => { down.open(); await up.wait; };
  await using(async ({ js, start }) => {
    const a = js("A", 'const app = await cua.getApp("Notes"); await app.click(1)');
    await down.wait;
    const b = start("B", 'const app = await cua.getApp("Notes"); await app.typeText("late")');
    await asked.wait;
    b.stop();
    assert.match((await js("B", "nodeRepl.write('available')")).text, /available$/);
    up.open();
    assert.equal((await a).failed, false);
    assert.equal((await js("A", "await app.getAXState()")).failed, false);
    assert.equal(backend.events.some((e) => e.type === "type"), false);
  }, { backend, answer: (card) => { if (card.session === "B") asked.open(); return "accept"; } });
});

test("an expired input stops only its own id on its original wire after another session connects", options, async () => {
  for (const client of [new DriverClient("unused"), new SocketClient({ socketPath: "unused" })]) {
    const first = [], second = [];
    function attach(log) {
      const wire = { pendingOwn: new Map(), write(line) { log.push(JSON.parse(line)); } };
      if (client instanceof DriverClient) client.child = { stdin: wire };
      else client.socket = wire;
    }
    attach(first);
    const expired = calls.run({ session: "A" }, () => client.request("press_key", {}, 30));
    await Promise.resolve();
    attach(second);
    const active = calls.run({ session: "B" }, () => client.request("type_text"));
    await assert.rejects(expired, { code: "driver_timeout" });
    assert.deepEqual(first.map((row) => row.cmd), ["press_key", "stop_act"]);
    assert.deepEqual(first[1].acts, [first[0].id]);
    assert.deepEqual(second.map((row) => row.cmd), ["type_text"]);
    assert.notEqual(first[0].id, second[0].id);
    client.waiting().get(second[0].id).resolve("finished");
    assert.equal(await active, "finished");
  }
});

test("taking an app back starts a fresh observation even when the previous list was discarded", options, async () => {
  const backend = createMemoryBackend();
  const observations = [];
  backend.click = async ({ look, quiet }) => {
    observations.push([calls.getStore().session, look, quiet]);
    return look ? { changed: false, quiet: "same-target" } : {};
  };
  await using(async ({ js }) => {
    const click = "await app.click([10,10])";
    assert.equal((await js("A", "const app = await cua.getApp('Notes'); " + click)).failed, false);
    assert.equal((await js("A", "await app.getAXState(); " + click)).failed, false);
    assert.equal((await js("B", "const app = await cua.getApp('Notes'); await app.setValue(1,'changed')")).failed, false);
    assert.match((await js("A", click)).text, /Another session/);
    const fresh = await js("A", "await app.getAXState(); " + click);
    assert.match(fresh.text, /changed/);
    assert.equal(fresh.images, 0);
    assert.deepEqual(observations, [["A", true, undefined], ["A", false, "same-target"], ["A", true, undefined]]);
  }, { backend });
});
