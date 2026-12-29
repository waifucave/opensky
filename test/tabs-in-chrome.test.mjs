// The built-in browser's own page code in a real Chrome, headless, on pages served from this computer. OPENSKY_CHROME names the program; without it nothing is
// started (the Try workflow gives it).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BuiltinBrowser } from "../src/browser/builtin-client.mjs";

const PAGE = `<!doctype html><title>First</title><style>button,input{display:inline-block;height:24px}</style>
<h1>First page</h1>
<div style="position:relative"><button onclick="hit('Save')">Save</button><button id="gone" onclick="hit('Later')">Later</button>
<input aria-label="Name"><input aria-label="Off" disabled><label>City <input id="city"></label></div>
<div id="pane" style="height:80px;width:300px;overflow:auto">${Array.from({ length: 40 }, (_, i) => `<div><button onclick="hit('row ${i}')">row ${i}</button></div>`).join("")}</div>
<p style="width:200px;font:16px/20px monospace">some words <a href="#x" onclick="hit('link')">a link that is broken over lines</a></p>
<ul id="list">${["Bread", "Milk", "Eggs"].map((name) => `<li><span>${name}</span> <button onclick="hit('delete ' + this.previousElementSibling.textContent)">Delete</button></li>`).join("")}<li>Tea <button>−</button> <b id="count">1</b> <button aria-label="More tea" onclick="count.textContent = 1 + Number(count.textContent)">+</button></li></ul>
<ul id="wares">${["Rice", "Salt"].map((name, at) => `<li><a href="#w" onclick="hit(this.textContent)"><span>${name}</span></a> <svg width="9" height="9"><title>icon ${at}</title></svg> <button aria-label="Buy ${name}" onclick="hit('buy ${name}')">Buy</button></li>`).join("")}<li>Gold <b id="price">61,204.10</b> <button aria-label="Buy gold" onclick="hit('gold')">Buy</button></li></ul>
<section id="orders">${[1001, 1002, 1003].map((id) => `<div class="card"><div><span>Order</span> <span class="id">${id}</span></div><div><button onclick="hit('pay')">Pay</button></div></div>`).join("")}</section>
<ul id="fields">${["Oats", "Rye"].map((name) => `<li><input value="${name}"> <button onclick="hit('drop ' + this.previousElementSibling.value)">Drop</button></li>`).join("")}</ul>
<label id="upload">Upload <input type="file" style="width:1px"></label>
<fancy-box></fancy-box><div style="height:2000px"></div><button onclick="hit('Far')">Far</button>
<script>
hits = []; hit = (name) => hits.push(name); shown = 0;
addEventListener("pageshow", (event) => { shown = event.persisted ? "kept" : "loaded"; });
customElements.define("fancy-box", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = "<button aria-label=Inner>In <slot></slot></button>"; this.shadowRoot.firstChild.onclick = () => hit("Inner"); } });
</script>`;
// A long page: cards with a price, a counter and three buttons each.
const LONG = `<!doctype html><title>Long</title><main>${Array.from({ length: 700 }, (_, i) => `<div class="card"><h3>Ware ${i}</h3><p>Some words about it</p><span>${i}.50</span><div><button>−</button><b>1</b><button>+</button></div><button>Buy</button></div>`).join("")}</main>`;
const OTHER = `<!doctype html><title>Second</title><h1>Second page</h1>${Array.from({ length: 60 }, (_, i) => `<button>other ${i}</button>`).join(" ")}`;

async function open() {
  const server = http.createServer((request, reply) => { reply.setHeader("content-type", "text/html"); reply.end(request.url === "/second" ? OTHER : request.url === "/long" ? LONG : PAGE); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const profile = await mkdtemp(path.join(os.tmpdir(), "opensky-chrome-"));
  const child = spawn(process.env.OPENSKY_CHROME, ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--password-store=basic", "--use-mock-keychain", "--mute-audio", "about:blank"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const waiting = new Map(), listeners = new Set();
  let id = 0, rest = Buffer.alloc(0);
  child.stdio[4].on("data", (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    for (let at; (at = rest.indexOf(0)) >= 0; rest = rest.subarray(at + 1)) {
      const message = JSON.parse(rest.subarray(0, at).toString("utf8"));
      if (message.id == null) for (const one of listeners) one(message);
      else { waiting.get(message.id)?.(message); waiting.delete(message.id); }
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    waiting.set(++id, (message) => (message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result)));
    child.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 700, deviceScaleFactor: 1, mobile: false }, sessionId);
  await send("Page.enable", {}, sessionId);
  const run = async (expression) => {
    const reply = await send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  };
  const until = async (expression) => { for (let n = 0; n < 200; n += 1) { if (await run(expression).catch(() => false)) return; await new Promise((resolve) => setTimeout(resolve, 50)); } throw new Error(`never: ${expression}`); };
  const browser = new BuiltinBrowser({
    onRelease() {},
    async request(method, args) {
      if (method === "eval") return { value: await run(args.expression) };
      if (method === "cdp") return send(args.cdpMethod, args.params, sessionId);
      assert.equal(method, "back");
      const { currentIndex, entries } = await send("Page.getNavigationHistory", {}, sessionId);
      await send("Page.navigateToHistoryEntry", { entryId: entries[currentIndex - 1].id }, sessionId);
      await until("document.title === 'First' && document.readyState === 'complete' && shown");
      return { url: `${base}/`, title: "First" };
    },
  });
  return {
    run,
    tab: browser.tabById(targetId),
    go: async (where) => { await send("Page.navigate", { url: base + where }, sessionId); await until(`location.pathname === ${JSON.stringify(where)} && document.readyState === "complete"`); },
    close: async () => { child.kill("SIGKILL"); server.close(); server.closeAllConnections(); await new Promise((resolve) => (child.exitCode == null && child.signalCode == null ? child.once("exit", resolve) : resolve())); await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {}); },
  };
}

test("in Chrome a tab's numbers go to their own elements, or are refused in words", { skip: !process.env.OPENSKY_CHROME, timeout: 120000 }, async (t) => {
  const { run, tab, go, close } = await open();
  try {
    await go("/");
    const numbers = async () => Object.fromEntries([...(await tab.snapshot()).matchAll(/^\s*\[(\d+)\] (\S+) "(.*)" bounds/gm)].map(([, number, role, name]) => [`${role} ${name}`, Number(number)]));
    const hits = () => run("hits.splice(0).join()");
    const first = await numbers();
    const click = (name) => tab.click({ element_index: first[name] });
    for (const [name, hit] of [["button Save", "Save"], ["button row 1", "row 1"], ["button row 35", "row 35"], ["button Far", "Far"], ["a a link that is broken over lines", "link"], ["button Inner", "Inner"], ["button Save", "Save"]]) {
      assert.ok(Number.isInteger(first[name]), `${name} in ${JSON.stringify(first)}`);
      await click(name);
      assert.equal(await hits(), hit);
    }
    // Scrolled since, and read again: the numbers are the ones there were.
    await run("scrollTo(0, 5000), true");
    assert.deepEqual(await numbers(), first);
    await run("scrollTo(0, 0), true");
    await run("cover = document.body.appendChild(document.createElement('div')), cover.textContent = 'We use cookies', cover.style = 'position:fixed;inset:0;background:#fff', true");
    await assert.rejects(click("button Save"), /covered by something else on the page now: div "We use cookies"/);
    await assert.rejects(tab.click({ selector: "button" }), /covered by something else/);
    await run("cover.remove(), gone.style.visibility = 'hidden', true");
    await assert.rejects(click("button Later"), /is hidden on the page now/);
    // Hiding Later changed the form. Use the replacement numbers in the refusal,
    // including the fields, without another page read.
    const form = {};
    await assert.rejects(click("button Save"), error => {
      assert.match(error.message, /was button "Save".*nothing was done/);
      for (const [, n, role, name] of error.message.matchAll(/^\[(\d+)\] (\w+) "([^"]*)"/gm)) form[role + " " + name] = Number(n);
      return ["button Save", "input Name", "input Off"].every(name => Number.isInteger(form[name]) && form[name] !== first[name]);
    });
    assert.equal(await hits(), "");
    await tab.click({ element_index: form["button Save"] });
    assert.equal(await hits(), "Save");
    await run("pane.children[2].firstChild.textContent = 'row 99', true");
    await assert.rejects(click("button row 2"), /was button "row 2" and is button "row 99" now/);
    // The first item of a list goes, and the page writes the others into the rows that are left.
    const deletes = [...(await tab.snapshot()).matchAll(/\[(\d+)\] button "Delete"/g)].map(([, number]) => Number(number)).sort((a, b) => a - b);
    assert.equal(deletes.length, 3);
    await run("list.children[0].firstChild.textContent = 'Milk', list.children[1].firstChild.textContent = 'Eggs', list.children[2].remove(), true");
    let moved;
    await assert.rejects(tab.click({ element_index: deletes[1] }), error => {
      assert.match(error.message, /was button "Delete" in "Milk" and is button "Delete" in "Eggs" now.*or name the element by a selector/);
      moved = Number(error.message.match(/\[(\d+)\] button "Delete" in "Milk"/)?.[1]);
      return Number.isInteger(moved) && moved !== deletes[1];
    });
    assert.equal(await hits(), "");
    await tab.click({ element_index: moved });
    assert.equal(await hits(), "delete Milk");
    for (let n = 0; n < 2; n += 1) await tab.click({ element_index: first["button More tea"] });
    assert.equal(await run("count.textContent"), "3");
    // A price beside a name goes on; a link whose words stand in a part of it is another one with other words.
    await run("price.textContent = '61,209.80', wares.children[0].querySelector('title').textContent = 'icon 7', true");
    for (const [name, hit] of [["button Buy gold", "gold"], ["button Buy Rice", "buy Rice"]]) { await click(name); assert.equal(await hits(), hit); }
    const links = [...(await tab.snapshot()).matchAll(/\[(\d+)\] a ""/g)].map(([, number]) => Number(number)).sort((a, b) => a - b);
    assert.equal(links.length, 2);
    await tab.click({ element_index: links[0] });
    assert.equal(await hits(), "Rice");
    await run("wares.querySelector('a span').textContent = 'Salt', true");
    await assert.rejects(tab.click({ element_index: links[0] }), /was a "Rice" and is a "Salt" now/);
    // Rows that only a field names: typed in, the button beside it goes on; written anew by the page, it doesn't.
    const drops = [...(await tab.snapshot()).matchAll(/\[(\d+)\] button "Drop"/g)].map(([, number]) => Number(number)).sort((a, b) => a - b);
    await run("fields.querySelector('input').focus(), fields.querySelector('input').value = 'Oat milk', true");
    await tab.click({ element_index: drops[0] });
    assert.equal(await hits(), "drop Oat milk");
    await run("document.activeElement.blur(), fields.querySelector('input').value = 'Rye', true");
    await assert.rejects(tab.click({ element_index: drops[0] }), (error) => /is button "Drop" with something else beside it now/.test(error.message) && !/Rye|Oat/.test(error.message));
    // Cards that begin alike: the first order goes, and the page writes the next one into its card.
    const pays = [...(await tab.snapshot()).matchAll(/\[(\d+)\] button "Pay"/g)].map(([, number]) => Number(number)).sort((a, b) => a - b);
    assert.equal(pays.length, 3);
    await tab.click({ element_index: pays[0] });
    assert.equal(await hits(), "pay");
    await run("ids = [...orders.querySelectorAll('.id')], ids[0].textContent = '1002', ids[1].textContent = '1003', orders.lastChild.remove(), true");
    await assert.rejects(tab.click({ element_index: pays[0] }), /was button "Pay" in "Order 1001" and is button "Pay" in "Order 1002" now/);
    await assert.rejects(tab.click({ element_index: first["label Upload"] ?? (await numbers())["label "] }), /opens a file chooser/);
    await assert.rejects(tab.click({ selector: "#upload" }), /opens a file chooser/);
    assert.equal(await hits(), "");
    // Text goes to a field, or a field's label, and nowhere else.
    for (const name of ["button Save", "input Off", "a a link that is broken over lines"]) await assert.rejects(tab.click({ element_index: form[name] ?? first[name], typing: true }), /is no field that takes text/);
    await tab.click({ element_index: form["input Name"], typing: true });
    await tab.type("Ada");
    assert.equal(await run("document.querySelector('input').value"), "Ada");
    await tab.click({ element_index: form["button Save"] });
    assert.equal(await hits(), "Save");
    // A masked editor and its descendants contribute nothing to the containing row or page text.
    await run("document.body.insertAdjacentHTML('beforeend', '<ul><li>Public <div contenteditable style=-webkit-text-security:disc><span>private sample</span></div></li></ul>'), true");
    assert.doesNotMatch(await tab.snapshot(), /private sample/);
    assert.doesNotMatch(await tab.content(), /private sample/);
    // How long a long page takes, for the reader of the run.
    await go("/long");
    let began = performance.now();
    const long = await tab.snapshot();
    t.diagnostic(`a snapshot of ${await run("document.querySelectorAll('*').length")} elements took ${Math.round(performance.now() - began)} ms`);
    const buy = Number(/\[(\d+)\] button "Buy"/.exec(long)[1]);
    began = performance.now();
    await tab.click({ element_index: buy });
    t.diagnostic(`a click by its number took ${Math.round(performance.now() - began)} ms`);
    await go("/");
    // Another page, and back to this one, which Chrome may have kept as it was.
    await go("/second");
    const second = await numbers();
    assert.ok(Math.min(...Object.values(second)) > Math.max(...Object.values(first)));
    await tab.back();
    t.diagnostic(`the first page was ${await run("shown")}`);
    for (const name of ["button other 0", "button other 40"]) await assert.rejects(tab.click({ element_index: second[name] }), /No element_index/);
    assert.equal(await hits(), "");
    const again = await numbers();
    await tab.click({ element_index: again["button Save"] });
    assert.equal(await hits(), "Save");
  } finally {
    await close();
  }
});
