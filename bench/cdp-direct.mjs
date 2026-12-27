// A page read and a click through Chrome for Testing's headless shell over the DevTools
// protocol directly: the shape of MOSS's Browser path (packages/core/src/browser/headless/cdp.ts:
// --remote-debugging-pipe, NUL-framed JSON on fds 3 and 4, no port). Headless, no window, no
// network: the page is a local file and the flags are MOSS's own (flags.ts), including
// --use-mock-keychain and --password-store=basic so the shell never touches the Keychain.
//   node bench/cdp-direct.mjs --shell <chrome-headless-shell> --page <big.html> [--n 20]
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { createRun, flag, now, refuseIfBusy } from "./lib.mjs";

refuseIfBusy();
const argv = process.argv.slice(2);
const shell = String(flag(argv, "shell", ""));
const page = path.resolve(String(flag(argv, "page", "")));
const N = Number(flag(argv, "n", 20));
const builtin = flag(argv, "builtin", false);
if (!existsSync(shell) || !existsSync(page)) {
  console.error("--shell <chrome-headless-shell> and --page <file.html> are required");
  process.exit(2);
}
const profile = path.join(process.env.TMPDIR ?? "/tmp", "spd-cdp-profile");
rmSync(profile, { recursive: true, force: true });
mkdirSync(profile, { recursive: true });
const run = createRun("cdp-direct", { shell, page, N });

const FLAGS = [
  ...(builtin ? ["--headless"] : []),
  "--remote-debugging-pipe", `--user-data-dir=${profile}`,
  "--proxy-server=127.0.0.1:9", "--proxy-bypass-list=<-loopback>", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  "--no-first-run", "--no-default-browser-check", "--no-pings", "--disable-background-networking",
  "--disable-component-update", "--disable-extensions", "--disable-default-apps", "--disable-sync",
  "--disable-breakpad", "--disable-crash-reporter", "--disable-domain-reliability",
  "--disable-client-side-phishing-detection", "--disable-field-trial-config", "--metrics-recording-only",
  "--disable-notifications", "--deny-permission-prompts", "--password-store=basic", "--use-mock-keychain",
  "--mute-audio", "--force-device-scale-factor=1", "--disable-background-timer-throttling",
  "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "about:blank",
];

const started = now();
const child = spawn(shell, FLAGS, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
const toBrowser = child.stdio[3];
const fromBrowser = child.stdio[4];
let seq = 0;
const waiting = new Map();
const listeners = new Set();
let buffered = [];
let received = 0;
fromBrowser.on("data", (chunk) => {
  received += chunk.length;
  let from = 0;
  for (;;) {
    const at = chunk.indexOf(0, from);
    if (at < 0) break;
    buffered.push(chunk.subarray(from, at));
    const message = JSON.parse(Buffer.concat(buffered).toString("utf8"));
    buffered = [];
    from = at + 1;
    if (message.id != null && waiting.has(message.id)) {
      const done = waiting.get(message.id);
      waiting.delete(message.id);
      done(message);
    } else {
      for (const listener of listeners) listener(message);
    }
  }
  if (from < chunk.length) buffered.push(chunk.subarray(from));
});

function send(method, params = {}, sessionId) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${method} timed out`)); }, 30000);
    waiting.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(`${method}: ${message.error.message}`));
      else resolve(message.result);
    });
    toBrowser.write(Buffer.concat([Buffer.from(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })), Buffer.from([0])]));
  });
}

function once(method, sessionId) {
  return new Promise((resolve) => {
    const listener = (message) => {
      if (message.method === method && (!sessionId || message.sessionId === sessionId)) {
        listeners.delete(listener);
        resolve(message.params);
      }
    };
    listeners.add(listener);
  });
}

try {
  const version = await send("Browser.getVersion");
  run.row("start: spawn → first DevTools reply (the first run of a fresh binary is cold)", [now() - started], { note: version.product });
  let t = now();
  const { targetId } = await send("Target.createTarget", { url: "about:blank", ...(builtin ? {} : { width: 1280, height: 800 }) });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  if (builtin) await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
  await send("Page.enable", {}, sessionId);
  run.row("open a tab: createTarget + attach + Page.enable", [now() - t]);

  const url = `file://${page}`;
  const loads = [];
  for (let i = 0; i < Math.min(N, 5); i += 1) {
    t = now();
    const loaded = once("Page.loadEventFired", sessionId);
    await send("Page.navigate", { url }, sessionId);
    await loaded;
    loads.push(now() - t);
  }
  run.row("navigate to the 10,000-element page → load event", loads);

  const count = await send("Runtime.evaluate", { expression: "document.getElementsByTagName('*').length", returnByValue: true }, sessionId);
  run.note("elements on the page", count.result.value);

  const measure = async (label, fn) => {
    const samples = [];
    let bytes = 0;
    for (let i = 0; i < N; i += 1) {
      const before = received;
      t = now();
      await fn();
      samples.push(now() - t);
      bytes = received - before;
    }
    run.row(label, samples, { bytes, note: `${bytes} reply bytes` });
  };

  if (builtin) {
    // The real page code and input path, with a direct pipe in place of the MOSS broker.
    const { BuiltinBrowser } = await import("../src/browser/builtin-client.mjs");
    const evaluate = async (expression) => {
      const reply = await send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
      assert.equal(reply.exceptionDetails, undefined);
      return reply.result.value;
    };
    const browser = new BuiltinBrowser({
      onRelease() {},
      async request(method, args) {
        if (method === "eval") return { value: await evaluate(args.expression) };
        assert.equal(method, "cdp");
        return send(args.cdpMethod, args.params, sessionId);
      },
    });
    const tab = browser.tabById(targetId);
    await evaluate("window.hits = 0; document.querySelector('button').onclick = () => window.hits++; true");
    const first = await tab.snapshot();
    const index = Number(first.match(/\[(\d+)\] button "go 0"/)[1]);
    run.note("builtin snapshot characters", first.length);
    await measure("builtin snapshot", () => tab.snapshot());
    await measure("builtin click by number", () => tab.click({ element_index: index }));
    assert.equal(await evaluate("window.hits"), N);
    run.note("builtin hits", N);
    await evaluate("window.hits = 0; document.querySelector('button').onclick = () => { document.querySelector('h1').textContent = 'Result ' + ++window.hits; }; true");
    let expected = 0;
    await measure("builtin read, numbered click and verify", async () => {
      const current = await tab.snapshot();
      const button = Number(current.match(/\[(\d+)\] button "go 0"/)[1]);
      await tab.click({ element_index: button });
      assert.ok((await tab.snapshot()).includes(`h1 "Result ${++expected}"`));
    });
    run.note("builtin results verified", expected);
  }
  await send("Accessibility.enable", {}, sessionId);
  await measure("page read: Accessibility.getFullAXTree", () => send("Accessibility.getFullAXTree", {}, sessionId));
  await measure("page read: DOMSnapshot.captureSnapshot", () => send("DOMSnapshot.captureSnapshot", { computedStyles: [] }, sessionId));
  await measure("page read: Runtime.evaluate document.body.innerText", () => send("Runtime.evaluate", { expression: "document.body.innerText", returnByValue: true }, sessionId));
  // OpenSky's own page collector shape: role, name and box of every element, as values.
  const collector = `(() => { const out = []; for (const el of document.querySelectorAll('h1,p,a,button,input,td')) { const r = el.getBoundingClientRect(); out.push([el.tagName, (el.innerText || el.value || '').slice(0, 80), Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]); } return out; })()`;
  await measure("page read: Runtime.evaluate of a collector (every element's name and box)", () => send("Runtime.evaluate", { expression: collector, returnByValue: true }, sessionId));

  // A click: find the button, scroll it into view, press and release at its centre; the page counts clicks.
  await send("Runtime.evaluate", { expression: "window.__clicks = 0; document.addEventListener('click', (e) => { if (e.target.tagName === 'BUTTON') window.__clicks += 1; }, true); true" }, sessionId);
  const { root } = await send("DOM.getDocument", { depth: 0 }, sessionId);
  const clickOnce = async (index) => {
    const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: `tr:nth-child(${index}) button` }, sessionId);
    await send("DOM.scrollIntoViewIfNeeded", { nodeId }, sessionId);
    const { model } = await send("DOM.getBoxModel", { nodeId }, sessionId);
    const q = model.content;
    const x = (q[0] + q[2] + q[4] + q[6]) / 4;
    const y = (q[1] + q[3] + q[5] + q[7]) / 4;
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, sessionId);
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, sessionId);
  };
  const clicks = [];
  for (let i = 0; i < N; i += 1) {
    t = now();
    await clickOnce(1500 + i);
    clicks.push(now() - t);
  }
  const counted = await send("Runtime.evaluate", { expression: "window.__clicks", returnByValue: true }, sessionId);
  run.row("click: querySelector + scrollIntoView + box + press/release", clicks, { note: `page counted ${counted.result.value} of ${N} clicks` });

  const typed = [];
  for (let i = 0; i < N; i += 1) {
    const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: `tr:nth-child(${1500 + i}) input` }, sessionId);
    t = now();
    await send("DOM.focus", { nodeId }, sessionId);
    await send("Input.insertText", { text: "opensky speed line" }, sessionId);
    typed.push(now() - t);
  }
  run.row("type a line: DOM.focus + Input.insertText", typed);

  await measure("screenshot: Page.captureScreenshot jpeg q80, 1280x800", () => send("Page.captureScreenshot", { format: "jpeg", quality: 80 }, sessionId));
  await send("Browser.close").catch(() => {});
} finally {
  const exited = new Promise((resolve) => child.once("exit", resolve));
  if (child.exitCode == null) child.kill();
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
  run.save();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* the shell may still be writing */ }
}
process.exit(0);
