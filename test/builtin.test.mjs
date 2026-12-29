import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { BuiltinBrowser, BuiltinClient } from "../src/browser/builtin-client.mjs";

/** A stand-in for the core broker: it connects into the client's listener and answers there,
 *  the same JSON-line protocol over a real socket. */
function fakeBroker(socket) {
  const tabs = new Map();
  const calls = [];
  let seq = 0;
  let secureFocus = false;
  let setterVerdict = "ok";
  let pickerFacts = false;
  socket.setEncoding("utf8");
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      const request = JSON.parse(line);
      calls.push(request);
      const reply = (result) => socket.write(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
      const facts = (tab) => ({ url: tab.url, title: tab.title });
      if (request.method === "create") {
        const id = `tab-${++seq}`;
        const tab = { id, url: request.url ?? "about:blank", title: "Example" };
        tabs.set(id, tab);
        reply({ tab: id, ...facts(tab), viewport: { width: 1280, height: 800 } });
      } else if (request.method === "list") {
        reply({ tabs: [...tabs.values()].map((tab) => ({ id: tab.id, ...facts(tab) })) });
      } else if (request.method === "close") {
        tabs.delete(request.tab);
        reply({});
      } else if (request.method === "navigate") {
        const tab = tabs.get(request.tab);
        tab.url = request.url;
        reply({ tab: facts(tab) });
      } else if (request.method === "facts") {
        reply({ tab: facts(tabs.get(request.tab)) });
      } else if (request.method === "eval") {
        const expression = request.expression;
        let value = null;
        if (expression.includes("setFieldBySelector") || expression.includes("setFieldAtPoint")) value = setterVerdict;
        else if (expression.includes("fieldFactsBySelector")) value = pickerFacts ? { secure: false, select: false, file: false, picker: true, editable: false } : { secure: false, select: false, file: false, picker: false, editable: false };
        else if (expression.includes("activeElement") && !expression.includes("visit")) value = secureFocus ? "secure" : "";
        else if (expression.includes("visit")) value = [{ index: 0, role: "link", name: "Go", depth: 0, bounds: { x: 0, y: 0, width: 10, height: 10 }, at: { x: 5, y: 5 } }];
        else if (expression.includes("serialize")) value = "<html>ok</html>";
        else if (expression.includes("Boolean(")) value = true;
        else if (expression.includes("querySelector")) value = { x: 5, y: 6 };
        reply({ value, tab: facts(tabs.get(request.tab)) });
      } else if (request.method === "cdp") {
        reply({});
      } else if (request.method === "screenshot") {
        reply({ data: Buffer.from("png-bytes").toString("base64"), width: 1280, height: 800, mimeType: "image/png" });
      } else {
        reply({});
      }
    }
  });
  return {
    calls,
    tabs,
    setSecureFocus(value) { secureFocus = value; },
    setSetter(value) { setterVerdict = value; },
    setPicker(value) { pickerFacts = value; },
  };
}

test("a builtin tab drives over the broker socket: open, snapshot, act, picture, close", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "osky-builtin-"));
  const sock = path.join(dir, "builtin.sock");
  const client = new BuiltinClient({ socketPath: sock, sessionOf: () => "s_a" });
  await client.listen();
  const brokerSocket = net.connect(client.listenPath);
  await new Promise((resolve) => brokerSocket.once("connect", resolve));
  const broker = fakeBroker(brokerSocket);
  const browser = new BuiltinBrowser(client);
  try {
    const tab = await browser.tabs.new("https://example.com/");
    assert.equal(tab.info().url, "https://example.com/");
    assert.match(await tab.snapshot(), /\[0\] link "Go"/);
    assert.equal(await tab.content(), "<html>ok</html>");
    await tab.click({ selector: "#go" });
    await tab.type("hello");
    await tab.press("Enter");
    await tab.scroll({ deltaY: 120 });
    const shot = await tab.screenshot();
    assert.equal(Buffer.from(shot.bytes).toString(), "png-bytes");
    assert.equal(shot.width, 1280);
    assert.equal((await browser.tabs.list()).length, 1);
    assert.equal(broker.calls[0].session, "s_a");
    await tab.select({ selector: "#country" }, "Canada");
    broker.setSetter("secure");
    await assert.rejects(() => tab.select({ selector: "#pw" }, "x"), (error) => error.code === "not_allowed" && /password or payment/.test(error.message));
    await assert.rejects(() => tab.type("hunter2", { selector: "#pw" }), (error) => error.code === "not_allowed");
    broker.setSetter("ok");
    const beforeDate = broker.calls.length;
    await tab.type("2026-01-01", { selector: "#when" });
    assert.equal(broker.calls.slice(beforeDate).some((call) => call.method === "cdp" && call.cdpMethod === "Input.insertText"), false);
    broker.setPicker(true);
    await assert.rejects(() => tab.click({ selector: "#when" }), (error) => error.code === "not_allowed" && /native menu or picker/.test(error.message));
    broker.setPicker(false);
    const beforeClick = broker.calls.length;
    await tab.click({ x: 1, y: 2 });
    const clickCalls = broker.calls.slice(beforeClick).filter((call) => call.method === "cdp");
    assert.equal(clickCalls.length, 3);
    assert.ok(clickCalls.every((call) => call.act !== undefined && call.act === clickCalls[0].act));
    const beforeClick2 = broker.calls.length;
    await tab.click({ x: 3, y: 4 });
    const clickCalls2 = broker.calls.slice(beforeClick2).filter((call) => call.method === "cdp");
    assert.notEqual(clickCalls2[0].act, clickCalls[0].act);
    const actsBefore = new Set(broker.calls.filter((call) => call.method === "cdp" && call.act !== undefined).map((call) => call.act));
    const tab2 = await browser.tabs.new("https://example.org/");
    const beforeTab2 = broker.calls.length;
    await tab2.click({ x: 9, y: 9 });
    const tab2Acts = broker.calls.slice(beforeTab2).filter((call) => call.method === "cdp").map((call) => call.act);
    assert.ok(tab2Acts.length > 0 && tab2Acts.every((act) => act === tab2Acts[0] && !actsBefore.has(act)));
    broker.setSecureFocus(true);
    await assert.rejects(() => tab.type("hunter2"), (error) => error.code === "not_allowed" && /password or payment field/.test(error.message));
    await assert.rejects(() => tab.press("Enter"), (error) => error.code === "not_allowed");
    broker.setSecureFocus(false);
    await tab.type("ordinary words");
    await tab.close();
    assert.equal((await browser.tabs.list()).length, 1);
    await tab2.close();
    assert.equal((await browser.tabs.list()).length, 0);
    brokerSocket.destroy();
    await assert.rejects(() => tab.snapshot(), (error) => error.code === "browser_disconnected" || error.code === "tab_closed");
  } finally {
    brokerSocket.destroy();
    await client.close().catch(() => {});
  }
});

test("with no broker connected, opening a tab says so in a plain sentence", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "osky-builtin-none-"));
  const client = new BuiltinClient({ socketPath: path.join(dir, "builtin.sock"), sessionOf: () => "s_a" });
  await client.listen();
  const browser = new BuiltinBrowser(client);
  try {
    await assert.rejects(
      () => client.request("create", {}, { connectWaitMs: 150 }),
      (error) => error.code === "browser_disconnected" && /not connected/.test(error.message),
    );
    assert.equal(browser.disconnected, false);
  } finally {
    await client.close().catch(() => {});
  }
});

test("each numbered click uses one live lookup for the check and the coordinates", async () => {
  const moves = [];
  let reads = 0;
  let kind;
  const browser = new BuiltinBrowser({
    onRelease() {},
    async request(method, args) {
      if (method === "create") return { tab: 1 };
      if (method === "eval") {
        reads++;
        return { value: [{ index: 3, inputType: kind, picker: kind === "date", bounds: { x: reads * 10, y: 0, width: 4, height: 6 }, at: { x: reads * 10 + 2, y: 3 } }] };
      }
      if (args.params.type === "mouseMoved") moves.push([args.params.x, args.params.y]);
      return {};
    },
  });
  const tab = await browser.tabs.new();
  await tab.click({ element_index: 3 });
  await tab.click({ element_index: 3 });
  assert.equal(reads, 2);
  assert.deepEqual(moves, [[12, 3], [22, 3]]);
  kind = "date";
  await assert.rejects(() => tab.click({ element_index: 3 }), /native menu or picker/);
  kind = "file";
  await assert.rejects(() => tab.click({ element_index: 3 }), /file chooser/);
  await assert.rejects(() => tab.click({ element_index: 4 }), /No element_index/);
  assert.equal(moves.length, 2);
});
