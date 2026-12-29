import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { placeOfNode } from "../src/browser/extension-session.mjs";
import { collectNodes, fieldFactsBySelector, focusedSecureField, paragraphMentions, selectorPoint, serializeDocument, setFieldAtPoint, setFieldBySelector } from "../src/browser/page-dom.mjs";

function element(tag, rect, options = {}) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs: { ...(options.attrs ?? {}) },
    children: options.children ?? [],
    childNodes: options.children ?? [],
    hidden: Boolean(options.hidden),
    rect: { top: rect.y, bottom: rect.y + rect.height, left: rect.x, right: rect.x + rect.width, ...rect },
    innerText: options.text ?? "",
    textContent: options.text ?? "",
    parentElement: options.parent ?? null,
    shadowRoot: null,
    get childElementCount() {
      return node.children.length;
    },
    getAttribute(name) {
      return node.attrs[name] ?? null;
    },
    hasAttribute(name) {
      return Object.hasOwn(node.attrs, name);
    },
    getBoundingClientRect() {
      return node.rect;
    },
    matches(sel) {
      const text = String(sel).trim();
      if (text === node.tagName.toLowerCase()) return true;
      if (text.startsWith(".") && String(node.attrs.class ?? "").split(/\s+/).includes(text.slice(1))) return true;
      return false;
    },
    getRootNode() {
      return node.shadowRoot ? { host: node } : node;
    },
  };
  for (const child of node.children) child.parentElement = node;
  if (options.shadow) {
    node.shadowRoot = { children: options.shadow, childNodes: options.shadow, host: node };
    for (const child of options.shadow) {
      child.parentElement = null;
      child.getRootNode = () => node.shadowRoot;
    }
  }
  return node;
}

function run(fn, context) {
  return vm.runInNewContext(`(${fn.toString()})`, context);
}

test("selectors pierce open shadow roots", () => {
  assert.match(selectorPoint.toString(), /querySelector/);
  const input = element("input", { x: 10, y: 10, width: 10, height: 10 });
  const host = element("host", { x: 0, y: 0, width: 40, height: 40 }, { shadow: [input] });
  const light = element("input", { x: 1, y: 1, width: 2, height: 2 }, { attrs: { class: "light" } });
  const body = element("body", { x: 0, y: 0, width: 800, height: 600 }, { children: [host, light] });
  const document = {
    nodeType: 9,
    body,
    documentElement: body,
    querySelector() {
      return null;
    },
  };
  host.parentElement = body;
  const point = run(selectorPoint, { document })("host input");
  assert.equal(point.x, 15);
  assert.equal(point.y, 15);
  const direct = run(selectorPoint, { document })("host > input");
  assert.equal(direct.x, 15);
  assert.equal(direct.y, 15);
});

test("snapshots prefer main content over nav and skip hidden wrappers", () => {
  assert.match(collectNodes.toString(), /visit/);
  assert.match(collectNodes.toString(), /shadowRoot/);
  assert.equal(collectNodes.toString().includes("querySelector"), false);
  const navLink = element("a", { x: 0, y: 0, width: 40, height: 20 }, { text: "Nav link" });
  const article = element("p", { x: 0, y: 80, width: 200, height: 40 }, { text: "Article body" });
  const hidden = element("p", { x: 0, y: 0, width: 10, height: 10 }, { text: "Secret", hidden: true });
  const script = element("script", { x: 0, y: 0, width: 0, height: 0 }, { text: "secret()" });
  const nav = element("nav", { x: 0, y: 0, width: 200, height: 40 }, { children: [navLink] });
  const main = element("main", { x: 0, y: 60, width: 400, height: 400 }, { children: [article] });
  const wrap = element("div", { x: 0, y: 60, width: 400, height: 400 }, { children: [main] });
  const body = element("body", { x: 0, y: 0, width: 800, height: 600 }, { children: [nav, wrap, hidden, script] });
  const document = { body, documentElement: body };
  const nodes = run(collectNodes, { document, window: { innerWidth: 800, innerHeight: 600 } })();
  assert.equal(nodes.some((node) => node.name === "Secret"), false);
  assert.equal(nodes.some((node) => node.name === "secret()"), false);
  assert.equal(nodes.some((node) => node.role === "div"), false);
  const articleAt = nodes.findIndex((node) => node.name === "Article body");
  const navAt = nodes.findIndex((node) => node.name === "Nav link");
  assert.ok(articleAt >= 0);
  assert.ok(navAt > articleAt);
});

test("a Wikipedia snapshot keeps the heading and a paragraph that names the subject", () => {
  const links = Array.from({ length: 1920 }, (_, index) => element("a", { x: 0, y: 0, width: 40, height: 16 }, { text: `Link ${index}` }));
  const nav = element("nav", { x: 0, y: 0, width: 800, height: 200 }, { children: links.slice(0, 40) });
  const rest = element("div", { x: 0, y: 0, width: 800, height: 400 }, { children: links.slice(40) });
  const title = element("span", { x: 0, y: 80, width: 200, height: 24 }, { text: "Ada Lovelace" });
  const heading = element("h1", { x: 0, y: 80, width: 400, height: 32 }, { text: "Ada Lovelace", children: [title] });
  const sentence = element("span", { x: 0, y: 120, width: 400, height: 20 }, { text: "Ada Lovelace was a mathematician." });
  const lead = element("p", { x: 0, y: 120, width: 600, height: 80 }, { text: "Ada Lovelace was a mathematician.", children: [sentence] });
  const empty = element("p", { x: 0, y: 220, width: 600, height: 40 }, { text: "", children: [element("span", { x: 0, y: 220, width: 10, height: 10 }, { text: "" })] });
  const main = element("main", { x: 0, y: 60, width: 800, height: 800 }, { children: [heading, lead, empty] });
  const body = element("body", { x: 0, y: 0, width: 800, height: 900 }, { children: [nav, rest, main] });
  const document = { body, documentElement: body };
  const nodes = run(collectNodes, { document, window: { innerWidth: 800, innerHeight: 600 } })();
  assert.equal(nodes.length <= 2000, true);
  const headingAt = nodes.findIndex((node) => node.role === "h1" && node.name.includes("Ada Lovelace"));
  const paragraphAt = nodes.findIndex((node) => node.role === "p" && node.name.includes("Ada Lovelace"));
  assert.ok(headingAt >= 0);
  assert.ok(paragraphAt >= 0);
  assert.ok(headingAt < 10);
  assert.ok(paragraphAt < 20);
  assert.equal(paragraphMentions(nodes, "Ada Lovelace"), true);
  const linksOnly = nodes.filter((node) => node.role === "a");
  assert.equal(paragraphMentions(linksOnly, "Ada Lovelace"), false);
  assert.equal(paragraphMentions([{ role: "p", name: "" }], "Ada Lovelace"), false);
});

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function decodeEntities(value) {
  return value
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)));
}

function htmlElement(tag) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs: {},
    children: [],
    hidden: false,
    parentElement: null,
    shadowRoot: null,
    parts: [],
    rect: { x: 0, y: 4000, width: 640, height: 18, top: 4000, bottom: 4018, left: 0, right: 640 },
  };
  Object.defineProperty(node, "childElementCount", { get() { return node.children.length; } });
  Object.defineProperty(node, "textContent", {
    get() {
      return node.parts.map((part) => (typeof part === "string" ? part : part.textContent)).join("");
    },
  });
  Object.defineProperty(node, "innerText", { get() { return node.textContent; } });
  node.getAttribute = (name) => node.attrs[name] ?? null;
  node.hasAttribute = (name) => Object.hasOwn(node.attrs, name);
  node.getBoundingClientRect = () => node.rect;
  node.getRootNode = () => node;
  return node;
}

function setRect(node, y, height) {
  node.rect = { x: 12, y, width: 640, height, top: y, bottom: y + height, left: 12, right: 652 };
}

function parseAttributes(source, node) {
  const attrs = source.replace(/^[A-Za-z0-9:-]+\s*/, "").replace(/\/\s*$/, "");
  const pattern = /([^\s=\/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  for (const match of attrs.matchAll(pattern)) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    node.attrs[name] = decodeEntities(value);
  }
  if (node.attrs.hidden != null || node.attrs["aria-hidden"] === "true") node.hidden = true;
}

function tagEnd(html, start) {
  let quote = "";
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }
    if (char === ">") return index;
  }
  return html.length - 1;
}

function parseHtml(html) {
  const root = htmlElement("document");
  const stack = [root];
  let index = 0;
  while (index < html.length) {
    if (html.startsWith("<!--", index)) {
      const end = html.indexOf("-->", index + 4);
      index = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html[index] !== "<") {
      const next = html.indexOf("<", index);
      const text = html.slice(index, next < 0 ? html.length : next);
      index = next < 0 ? html.length : next;
      if (text.trim()) stack[stack.length - 1].parts.push(decodeEntities(text));
      continue;
    }
    if (html[index + 1] === "/" ) {
      const end = html.indexOf(">", index);
      const name = html.slice(index + 2, end < 0 ? html.length : end).trim().split(/\s/)[0].toLowerCase();
      index = end < 0 ? html.length : end + 1;
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if (stack[depth].tagName === name.toUpperCase()) {
          stack.length = depth;
          break;
        }
      }
      continue;
    }
    if (html[index + 1] === "!" || html[index + 1] === "?") {
      const end = html.indexOf(">", index);
      index = end < 0 ? html.length : end + 1;
      continue;
    }
    const end = tagEnd(html, index + 1);
    const raw = html.slice(index + 1, end);
    index = Math.min(html.length, end + 1);
    const name = raw.match(/^[A-Za-z0-9:-]+/)?.[0]?.toLowerCase();
    if (!name) continue;
    const node = htmlElement(name);
    parseAttributes(raw, node);
    const parent = stack[stack.length - 1];
    parent.children.push(node);
    parent.parts.push(node);
    node.parentElement = parent.tagName === "DOCUMENT" ? null : parent;
    if (!/\/\s*$/.test(raw) && !VOID_TAGS.has(name)) stack.push(node);
  }
  return root;
}

function findTag(node, tag, predicate) {
  if (node.tagName === tag && (!predicate || predicate(node))) return node;
  for (const child of node.children) {
    const found = findTag(child, tag, predicate);
    if (found) return found;
  }
  return null;
}

test("a saved Wikipedia page keeps the heading and the lead paragraph", () => {
  const html = readFileSync(new URL("./fixtures/wikipedia-ada-lovelace.html", import.meta.url), "utf8");
  assert.match(html, /<h1\b[^>]*id="firstHeading"/);
  assert.match(html, /was an English/);
  const root = parseHtml(html);
  const body = findTag(root, "BODY");
  const heading = findTag(body, "H1", (node) => node.getAttribute("id") === "firstHeading");
  const lead = findTag(body, "P", (node) => node.textContent.includes("was an English"));
  assert.ok(body);
  assert.ok(heading);
  assert.ok(lead);
  let parent = heading.parentElement;
  let inHeader = false;
  while (parent) {
    if (parent.tagName === "HEADER") inHeader = true;
    parent = parent.parentElement;
  }
  assert.equal(inHeader, true);
  const viewH = 800;
  const elements = [];
  const walk = (node) => {
    elements.push(node);
    for (const child of node.children) walk(child);
  };
  walk(body);
  for (const node of elements) setRect(node, 4200, 16);
  setRect(heading, 48, 36);
  setRect(lead, 120, 96);
  const document = { body, documentElement: body };
  const nodes = run(collectNodes, { document, window: { innerWidth: 1200, innerHeight: viewH } })();
  assert.equal(nodes.length <= 2000, true);
  const headingAt = nodes.findIndex((node) => node.role === "h1" && node.name.includes("Ada Lovelace"));
  const paragraphAt = nodes.findIndex((node) => node.role === "p" && node.name.includes("Ada Lovelace") && node.name.toLowerCase().includes("mathematician"));
  const offscreenHeading = nodes.findIndex((node) => /^h[2-6]$/.test(node.role) && node.bounds.y >= viewH);
  assert.ok(headingAt >= 0);
  assert.ok(paragraphAt >= 0);
  assert.ok(headingAt < 5);
  assert.equal(paragraphMentions(nodes, "Ada Lovelace"), true);
  assert.ok(offscreenHeading > paragraphAt);
});

function field(tag, attrs, extra = {}) {
  const node = element(tag, { x: 0, y: 0, width: 120, height: 20 }, { attrs, ...extra });
  node.type = attrs.type ?? "";
  node.attributes = Object.entries(attrs).map(([name, value]) => ({ name, value }));
  return node;
}

test("the Playwright evaluation argument carries the selector or point and the requested field value together", () => {
  const label = field("input", { type: "text" });
  const size = field("select", {});
  size.options = [{ value: "L", text: "Large" }];
  const document = {
    querySelector: (selector) => selector === "#label" ? label : null,
    elementFromPoint: (x, y) => x === 20 && y === 30 ? size : null,
  };
  assert.equal(run(setFieldBySelector, { document })(["#label", "draft", "set"]), "ok");
  assert.equal(label.value, "draft");
  assert.equal(run(setFieldAtPoint, { document })([20, 30, "Large", "select"]), "ok");
  assert.equal(size.value, "L");
});

test("typing into a password field is refused; an ordinary field works", () => {
  const verdictFor = (focused) => run(focusedSecureField, { document: { activeElement: focused } })();
  const password = field("input", { type: "password", value: "hunter2secret" });
  assert.equal(verdictFor(password), "secure");
  const card = field("input", { type: "text", autocomplete: "cc-number", value: "4111111111111111" });
  assert.equal(verdictFor(card), "secure");
  const code = field("input", { type: "text", autocomplete: "one-time-code", value: "123456" });
  assert.equal(verdictFor(code), "secure");
  const ordinary = field("input", { type: "text", value: "hello" });
  assert.equal(verdictFor(ordinary), "");
  const plain = field("textarea", {}, { text: "notes" });
  plain.type = "";
  assert.equal(verdictFor(plain), "");
  const frame = field("iframe", { src: "https://js.stripe.com/frame.html" });
  assert.equal(verdictFor(frame), "frame");
});

test("choosing from a drop-down sets it, a date field is set directly, and a picker click is refused by its facts", () => {
  const events = [];
  class FakeEvent { constructor(type) { this.type = type; } }
  const select = field("select", { id: "country" });
  select.options = [{ value: "ca", text: "Canada", label: "Canada" }, { value: "us", text: "United States", label: "United States" }];
  select.dispatchEvent = (e) => { events.push(e.type); return true; };
  const date = field("input", { type: "date", id: "when" });
  date.dispatchEvent = (e) => { events.push(e.type); return true; };
  const password = field("input", { type: "password", id: "pw", value: "hunter2secret" });
  password.value = "hunter2secret";
  const byId = { country: select, when: date, pw: password };
  const document = {
    querySelector(sel) { return byId[sel.replace(/^#/, "")] ?? null; },
    body: null,
    documentElement: null,
  };
  const ctx = { document, Event: FakeEvent };
  assert.equal(run(setFieldBySelector, ctx)("#country", "Canada", "select"), "ok");
  assert.equal(select.value, "ca");
  assert.deepEqual(events, ["input", "change"]);
  assert.equal(run(setFieldBySelector, ctx)("#country", "Atlantis", "select"), "missing-option");
  assert.equal(run(setFieldBySelector, ctx)("#when", "2026-01-01", "set"), "ok");
  assert.equal(date.value, "2026-01-01");
  assert.equal(run(setFieldBySelector, ctx)("#pw", "whatever", "set"), "secure");
  assert.equal(password.value, "hunter2secret");
  const whenFacts = run(fieldFactsBySelector, ctx)("#when");
  assert.equal(whenFacts.picker, true);
  assert.equal(whenFacts.secure, false);
  assert.equal(whenFacts.select, false);
  assert.equal(run(fieldFactsBySelector, ctx)("#country").select, true);
  assert.equal(run(fieldFactsBySelector, ctx)("#pw").secure, true);
  assert.equal(run(fieldFactsBySelector, ctx)("#missing"), null);
});

test("a snapshot and the page text leave a secure field's value out, and keep an ordinary field's words", () => {
  const password = field("input", { type: "password", value: "hunter2secret", "aria-label": "Password" });
  const search = field("input", { type: "search", value: "ordinary words", "aria-label": "Search" });
  const cardArea = field("textarea", { autocomplete: "cc-number", "aria-label": "Card number" }, { text: "4111 1111 secret" });
  cardArea.childNodes = [{ nodeType: 3, textContent: "4111 1111 secret" }];
  const body = element("body", { x: 0, y: 0, width: 800, height: 600 }, { children: [password, search, cardArea] });
  body.attributes = [];
  password.parentElement = body;
  search.parentElement = body;
  cardArea.parentElement = body;
  const document = { body, documentElement: body };
  const nodes = run(collectNodes, { document, window: { innerWidth: 800, innerHeight: 600 } })();
  assert.equal(JSON.stringify(nodes).includes("hunter2secret"), false);
  assert.equal(JSON.stringify(nodes).includes("4111 1111 secret"), false);
  const html = run(serializeDocument, { document })();
  assert.equal(html.includes("hunter2secret"), false);
  assert.equal(html.includes("4111 1111 secret"), false);
  assert.match(html, /value="ordinary words"/);
  assert.equal(nodes.some((node) => node.name === "Search"), true);
});

test("an indexed read gives precisely that row of the ranked snapshot and reads its current position", () => {
  const box = { x: 32, y: 8, width: 18, height: 22 };
  const button = element("button", box, { text: "Go" });
  const children = Array.from({ length: 2050 }, (_, i) => element("p", { ...box, y: 2000 + i }, { text: String(i) }));
  children.push(button, element("h1", { ...box, y: 5000 }, { text: "Heading" }));
  const collect = run(collectNodes, { document: { body: element("body", box, { children }) } });
  const full = collect();
  assert.equal(full.length, 2000);
  const at = full.find((node) => node.name === "Go").index;
  for (const index of [0, at, 1999]) assert.equal(JSON.stringify(collect(index).map(({ at: _, ...node }) => node)), JSON.stringify([full[index]]));
  for (const index of [-1, 2000, "0", 0.1]) assert.equal(collect(index).length, 0);
  button.rect.x += 8;
  assert.equal(collect(at)[0].bounds.x, 40);
});

test("section ranking walks each row's ancestors only once and sees a new section on the next read", () => {
  const box = { x: 10, y: 1, width: 8, height: 8 };
  let rootReads = 0;
  const rows = Array.from({ length: 60 }, (_, i) => {
    const row = element(i % 2 ? "button" : "p", box, { text: String(i) });
    row.getRootNode = () => { rootReads++; return row; };
    return row;
  });
  const a = element("nav", box, { children: rows.slice(0, 30) });
  const b = element("main", box, { children: rows.slice(30) });
  const collect = run(collectNodes, { document: { body: element("body", box, { children: [a, b] }) } });
  assert.equal(collect()[0].name, "30");
  assert.ok(rootReads <= 2 * rows.length);
  a.tagName = "MAIN";
  b.tagName = "NAV";
  assert.equal(collect()[0].name, "0");
});

test("a number stays with its element after the page moved or grew, and names nothing once the element is gone or before a snapshot", () => {
  const box = { x: 10, y: 20, width: 60, height: 20 };
  const save = element("button", box, { text: "Save" });
  const body = element("body", { x: 0, y: 0, width: 800, height: 600 }, { children: [save] });
  const collect = run(collectNodes, { document: { body }, window: { innerWidth: 800, innerHeight: 600 } });
  assert.equal(collect(0).length, 0);
  const at = collect().find((node) => node.name === "Save").index;
  body.children.unshift(element("button", box, { text: "Delete" }));
  assert.equal(collect(at)[0].name, "Save");
  // Scrolled out of the window meanwhile: it is brought back before its place is told.
  save.rect = { ...save.rect, y: 1500 };
  save.scrollIntoView = () => { save.rect = { ...save.rect, y: 290 }; };
  assert.equal(collect(at)[0].bounds.y, 290);
  save.isConnected = false;
  assert.equal(collect(at).length, 0);
});

test("a selector's element is brought into the window, and a hidden one is said to be hidden", () => {
  const far = element("button", { x: 10, y: 1500, width: 60, height: 20 });
  far.scrollIntoView = () => { far.rect = { ...far.rect, y: 290 }; };
  const document = { nodeType: 9, querySelector: () => far };
  const point = run(selectorPoint, { document, window: { innerWidth: 800, innerHeight: 600 } });
  assert.equal(point("button").y, 300);
  far.rect = { x: 0, y: 0, width: 0, height: 0 };
  assert.equal(point("button").hidden, true);
});

// A page whose elements lie over each other in the order given, the last on top.
function layered(...elements) {
  const over = (root) => (x, y) => [...root].reverse().find((one) => x >= one.rect.x && x < one.rect.x + one.rect.width && y >= one.rect.y && y < one.rect.y + one.rect.height) ?? null;
  const body = element("body", { x: 0, y: 0, width: 800, height: 600 }, { children: elements });
  for (const one of elements) if (one.shadowRoot) one.shadowRoot.elementFromPoint = over(one.shadowRoot.children);
  return { body, document: { body, documentElement: body, elementFromPoint: over(elements) } };
}
const view = { innerWidth: 800, innerHeight: 600 };

test("a click goes to a place where the element lies on top; what is covered, hidden or out of reach is said to be", () => {
  const save = element("button", { x: 100, y: 100, width: 60, height: 20 }, { text: "Save" });
  const banner = element("section", { x: 0, y: 700, width: 800, height: 200 }, { text: "We use cookies" });
  const { document } = layered(save, banner);
  let visibility = "visible";
  const collect = run(collectNodes, { document, window: view, getComputedStyle: () => ({ visibility }) });
  const point = run(selectorPoint, { document: { ...document, querySelector: () => save }, window: view, getComputedStyle: () => ({ visibility }) });
  const at = collect().find((node) => node.name === "Save").index;
  assert.equal(JSON.stringify([collect(at)[0].at, point("button")]), JSON.stringify([{ x: 130, y: 110 }, { x: 130, y: 110 }]));
  banner.rect = { ...banner.rect, y: 0 };
  assert.equal(collect(at)[0].at.covered, 'section "We use cookies"');
  assert.equal(point("button").covered, 'section "We use cookies"');
  // In a part of the page that scrolls by itself: brought out from under what covers it there.
  save.scrollIntoView = () => { save.rect = { ...save.rect, y: 300 }; };
  assert.equal(collect(at)[0].at.y, 310);
  visibility = "hidden";
  assert.equal(collect(at)[0].at.hidden, true);
  visibility = "visible";
  save.scrollIntoView = () => {};
  save.rect = { ...save.rect, y: 900 };
  assert.equal(collect(at)[0].at.away, true);
});

test("an element in a shadow root, a link over two lines and a field under its own label are clicked where they are", () => {
  const inner = element("button", { x: 10, y: 10, width: 40, height: 20 }, { text: "Inner" });
  const host = element("fancy-box", { x: 0, y: 0, width: 100, height: 40 }, { shadow: [inner] });
  const link = element("a", { x: 100, y: 100, width: 400, height: 40 }, { text: "A long link" });
  link.getClientRects = () => [{ x: 400, y: 100, width: 100, height: 20 }, { x: 100, y: 120, width: 60, height: 20 }];
  const between = element("p", { x: 200, y: 100, width: 190, height: 40 }, { text: "Other words" });
  const box = element("input", { x: 300, y: 300, width: 20, height: 20 }, { attrs: { "aria-label": "Agree" } });
  const label = element("label", { x: 290, y: 290, width: 200, height: 40 }, { text: "Agree" });
  label.control = box;
  const { document } = layered(host, link, between, box, label);
  const collect = run(collectNodes, { document, window: view });
  const at = (role) => collect(collect().find((node) => node.role === role).index)[0].at;
  assert.equal(JSON.stringify([at("button"), at("a"), at("input")]), JSON.stringify([{ x: 30, y: 20 }, { x: 450, y: 110 }, { x: 310, y: 310 }]));
});

test("a number means one element for the page's life: not another one after a scroll, a row that says something else, or a page before", () => {
  const box = { x: 10, y: 20, width: 60, height: 20 };
  const rows = ["One", "Two", "Three"].map((text, i) => element("button", { ...box, y: 20 + i * 400 }, { text }));
  const { document } = layered(...rows);
  const context = { document, window: view };
  const collect = run(collectNodes, context);
  const numbers = () => Object.fromEntries(collect().filter((node) => node.role === "button").map((node) => [node.name, node.index]));
  const first = numbers();
  // Scrolled: what is in the window is listed first now, under the numbers as before.
  rows.forEach((row, i) => { const y = 20 + i * 400 - 800; row.rect = { ...box, y, top: y, bottom: y + 20, left: 10, right: 70 }; });
  assert.deepEqual(numbers(), first);
  // The page uses the second row again for something else.
  rows[1].innerText = "Four";
  const refused = collect(first.Two)[0];
  assert.deepEqual([refused.was, refused.changed, refused.at], ['button "Two"', 'button "Four"', undefined]);
  const then = numbers();
  assert.ok(then.Four > Math.max(...Object.values(first)));
  assert.equal(collect(first.Two).length, 0);
  assert.equal(collect(first.One)[0].name, "One");
  // Another page of the same tab begins behind the numbers there were.
  const other = run(collectNodes, { document: layered(element("button", box, { text: "Else" })).document, window: view });
  assert.equal(Math.min(...other(null, 40).map((node) => node.index)), 40);
  assert.equal(other(first.One).length, 0);
});

test("which elements take text: fields, a field's label and editable areas, not buttons, links or fields that are off", () => {
  const box = { x: 10, y: 20, width: 60, height: 20 };
  const make = (tag, props = {}, text = "x") => Object.assign(element(tag, box, { text }), props);
  const field = make("input", { type: "text" });
  const editor = make("div", { isContentEditable: true }, "draft");
  editor.attrs.contenteditable = "";
  const elements = { field, area: make("textarea"), editor, label: make("label", { control: field }), button: make("button"), link: make("a"), tick: make("input", { type: "checkbox" }), off: make("input", { type: "text", disabled: true }), fixed: make("input", { type: "text", readOnly: true }), loose: make("label", { control: null }) };
  const document = { body: element("body", { x: 0, y: 0, width: 800, height: 600 }, { children: Object.values(elements) }) };
  const collect = run(collectNodes, { document, window: view });
  const nodes = collect().sort((a, b) => a.index - b.index);
  assert.equal(nodes.length, Object.keys(elements).length + 1);
  assert.equal(nodes.filter((node) => node.takesText).map((node) => node.tag).sort().join(), "DIV,INPUT,LABEL,TEXTAREA");
  // Editing in place keeps the focused target. The text is never a snapshot name.
  document.activeElement = editor;
  const at = nodes.find((node) => node.tag === "DIV").index;
  editor.innerText = "draft and more";
  const current = collect(at)[0];
  assert.ok(current.at);
  assert.equal(current.name, "");
});

test("with the focus nowhere there is nothing to type into", () => {
  const body = field("body", {});
  const verdict = (document) => run(focusedSecureField, { document })();
  assert.equal(verdict({ body, activeElement: body }), "none");
  assert.equal(verdict({ body, activeElement: null }), "none");
  assert.equal(verdict({ body, activeElement: body, designMode: "on" }), "");
  assert.equal(verdict({ body, activeElement: field("div", {}) }), "");
});

// An element of a page with the texts in it as nodes of their own: make("li", {}, "Milk", make("button", {}, "Delete")).
function make(tag, props, ...kids) {
  const box = { x: 10, y: 20, width: 60, height: 20 };
  const nodes = kids.map((kid) => (typeof kid === "string" ? { nodeType: 3, textContent: kid } : kid));
  const node = element(tag, box, { children: nodes.filter((kid) => kid.nodeType === 1), attrs: props.attrs });
  node.childNodes = nodes;
  for (const words of ["textContent", "innerText"]) Object.defineProperty(node, words, { get: () => node.childNodes.map((kid) => kid.textContent).join(""), set: (text) => { node.childNodes = [{ nodeType: 3, textContent: text }]; node.children.length = 0; }, configurable: true });
  Object.defineProperty(node, "previousElementSibling", { get: () => node.parentElement?.children[node.parentElement.children.indexOf(node) - 1] ?? null });
  Object.defineProperty(node, "nextElementSibling", { get: () => node.parentElement?.children[node.parentElement.children.indexOf(node) + 1] ?? null });
  const { attrs: _, ...rest } = props;
  return Object.assign(node, rest);
}
const drop = (node) => { const { children, childNodes } = node.parentElement; children.splice(children.indexOf(node), 1); childNodes.splice(childNodes.indexOf(node), 1); const gone = (one) => { one.isConnected = false; one.children.forEach(gone); }; gone(node); };
/** The page with these in it: `number(control)` from a snapshot, `now(number)` as an act finds it. */
function page(...kids) {
  const body = make("body", {}, make("section", {}, ...kids));
  const document = { body, activeElement: body };
  const context = { document, window: view };
  const collect = run(collectNodes, context);
  const boxes = new Map();
  const number = (control) => { const y = boxes.size + 1; control.rect = { ...control.rect, height: 20 + y }; boxes.set(control, 20 + y); return collect().find((node) => node.bounds.height === 20 + y).index; };
  return { number, context, collect, now: (index) => collect(index)[0], focus: (field) => { document.activeElement = field; } };
}

test("a row that a page uses again for something else makes its button another one, though the button says the same", () => {
  for (const [tag, wrap, names] of [["li", "span", ["Bread", "Milk", "Eggs"]], ["tr", "td", ["Order 1000", "Order 1001", "Order 1002"]], ["div", "span", ["Bread", "Milk", "Eggs"]], ["li", null, ["Bread", "Milk", "Eggs"]]]) {
    const rows = names.map((name) => { const words = wrap ? make(wrap, {}, name) : { nodeType: 3, textContent: name }; const press = make("button", {}, "Delete"); return { row: make(tag, {}, words, press), words, press }; });
    const { number, now } = page(...rows.map(({ row }) => row));
    const [first, second, third] = rows.map(({ press }) => number(press));
    assert.equal(now(second).name, "Delete");
    // The first item goes: the page writes the others into the rows that are left.
    rows[0].words.textContent = names[1]; rows[1].words.textContent = names[2]; drop(rows[2].row);
    const refused = now(second);
    assert.deepEqual([refused.was, refused.changed, refused.at], [`button "Delete" in "${names[1]}"`, `button "Delete" in "${names[2]}"`, undefined], tag);
    const gone = now(third);
    assert.equal(gone.changed, "gone");
    assert.equal(gone.at, undefined);
    assert.equal(gone.current.length, 2);
    assert.equal(now(third), undefined);
    assert.ok(rows.slice(0, 2).every(({ press }) => number(press) > third), tag);
    assert.equal(now(first), undefined);
  }
});

test("a text that stands in several pieces names its row as one", () => {
  for (const parts of [["Order ", { nodeType: 3, textContent: "1001" }], ["Order ", make("b", {}, "1001")]]) {
    const press = make("button", {}, "Open");
    const { number, now } = page(make("tr", {}, make("td", {}, ...parts), make("td", {}, press)));
    const at = number(press);
    parts.at(-1).textContent = "1002";
    const row = now(at);
    assert.equal(row.changed ?? "not refused", 'button "Open" in "Order 1002"');
  }
});

// A list of rows, `[the row's parts, its control]` each: the number of the first one's control after `change`, as an act finds it.
const after = (rows, change, list = "ul", row = "li", focusedEdit = false) => {
  const { number, now, focus } = page(make(list, {}, ...rows.map(([kids]) => make(row, {}, ...kids))));
  const at = number(rows[0][1]);
  assert.equal(now(at).changed, undefined);
  change({ focus, press: () => assert.equal(now(at).changed, undefined) });
  const { was, changed } = now(at);
  // Only a press may ignore the active edit. A new snapshot records its actual state.
  assert.equal(number(rows[0][1]) === at, !changed && !focusedEdit);
  return changed ? `${was} -> ${changed}` : "goes on";
};
const says = (textContent) => ({ nodeType: 3, textContent });
const button = (text, attrs) => make("button", { attrs }, text);

test("a value or a count that stands with a row's name is no part of it", () => {
  for (const [kids, live, next] of [
    [["Bitcoin "], make("b", {}, "61,204.10"), "61,209.80"],
    [["Boil eggs "], make("strong", {}, "4:59"), "4:58"],
    [["Bitcoin "], says("$61,204.10"), "$61,209.80"],
    [[], says("Milk × 2"), "Milk × 3"],
    [["Milk "], make("b", {}, "2"), "3"],
    [[], says("Inbox (3)"), "Inbox (4)"],
    [[], says("受信トレイ（３）"), "受信トレイ（４）"],
    [[], says("受信トレイ（3件）"), "受信トレイ（4件）"],
    [[], says("البريد (٣)\u200f"), "البريد (٤)\u200f"],
    [[], says("\u200fالبريد \u2067(٣)\u2069"), "\u200fالبريد \u2067(٤)\u2069"],
  ]) {
    const press = button("Open");
    assert.equal(after([[[...kids, live, press], press], [["Eggs", button("Open")], null]], () => { live.textContent = next; }), "goes on", next);
  }
  // A number before the name may be the row's own, and is part of it; how far something is isn't.
  for (const [count, next, says] of [["３件", "４件"], ["٣", "٤"], ["1.", "2."], ["#1", "#2"], ["1001", "1002"], ["4.50", "4.80"], ["45%", "46%", "goes on"], ["４５％", "４６％", "goes on"]]) {
    const press = button("Delete"), place = make("span", {}, count), name = make("span", {}, "Milk");
    assert.equal(after([[[place, name, press], press]], () => { place.textContent = next; }), says ?? `button "Delete" in "${count} Milk" -> button "Delete" in "${next} Milk"`);
    place.textContent = count;
    assert.equal(after([[[place, name, press], press]], () => { name.textContent = "Eggs"; }), says ? 'button "Delete" in "Milk" -> button "Delete" in "Eggs"' : `button "Delete" in "${count} Milk" -> button "Delete" in "${count} Eggs"`);
  }
});

test("a value behind a name changes alone, or the row is another one", () => {
  for (const [value, next] of [[make("b", {}, "4.50"), "4.80"], [make("b", {}, "2"), "3"]]) {
    const press = button("Buy"), kind = make("span", {}, "Green"), other = [["Coffee ", make("b", {}, "9.00"), make("span", {}, "Brown"), button("Buy")], null];
    const first = value.textContent;
    assert.equal(after([[["Tea ", value, kind, press], press], other], () => { value.textContent = next; }), "goes on");
    value.textContent = first;
    assert.equal(after([[["Tea ", value, kind, press], press], other], () => { value.textContent = next; kind.textContent = "Black"; }), `button "Buy" in "Tea ${first} Green" -> button "Buy" in "Tea ${next} Black"`);
    // Beside a link that leads elsewhere now, too.
    value.textContent = first;
    const link = make("a", { attrs: { href: "/tea/1" } }, "More");
    assert.match(after([[["Tea ", value, link, press], press], other], () => { value.textContent = next; link.attrs.href = "/tea/2"; }), / -> /);
  }
});

test("a count or a value is part of the name where another row of the list differs by that alone", () => {
  for (const [name, first, second] of [["Untitled ", "(2)", "(3)"], ["Version ", "1.2", "1.3"], ["Table ", "× 2", "× 3"]]) {
    const press = button("Delete"), text = says(first);
    const said = after([[[name, text, press], press], [[name, says(second), button("Delete")], null]], () => { text.textContent = second; });
    assert.equal(said, `button "Delete" in "${name}${first}" -> button "Delete" in "${name}${second}"`);
  }
});

test("a name in two texts with a comment between them is one", () => {
  const press = button("Open"), number = says("1001");
  assert.equal(after([[["Order ", { nodeType: 8, textContent: " " }, number, press], press]], () => { number.textContent = "1002"; }), 'button "Open" in "Order 1001" -> button "Open" in "Order 1002"');
});

test("a control whose words stand in a part of it is another one once they name something else", () => {
  const link = (...kids) => make("a", {}, ...kids);
  let name = make("span", {}, "Milk"), a = link(name);
  assert.equal(after([[[a, button("Delete")], a], [[link(make("span", {}, "Bread"))], null]], () => { name.textContent = "Eggs"; }), 'a "Milk" -> a "Eggs"');
  // Two that begin alike are told apart by all they say.
  let order = make("span", {}, "1001");
  a = link(make("span", {}, "Order"), order);
  assert.equal(after([[[a], a], [[link(make("span", {}, "Order"), make("span", {}, "1002"))], null]], () => { order.textContent = "1002"; }), 'a "Order 1001" -> a "Order 1002"');
  // The new preview is part of the link even when the contact name stays the same.
  const said = make("span", {}, "See you there");
  a = link(make("span", {}, "Ada"), said);
  assert.equal(after([[[a], a], [[link(make("span", {}, "Grace"), make("span", {}, "Hello"))], null]], () => { said.textContent = "typing…"; }), 'a "Ada See you there" -> a "Ada typing…"');
});

test("a row that nothing names is what all its buttons say", () => {
  const press = () => button("Delete");
  for (const [first, next, attrs] of [["Ann", "Anna"], ["林", "小林"], ["Follow", "Following"], ["Milk", "Eggs", { role: "checkbox", "aria-checked": "false" }], ["Milk", "Eggs", { "aria-pressed": "false" }], ["Milk", "Eggs", { role: "switch" }], ["12", "13"]]) {
    // Alone in its list, beside another, and beside one that says the same.
    for (const others of [[], ["Bread"], [first]]) {
      const control = press(), name = button(first, attrs);
      const said = after([[[name, control], control], ...others.map((one) => [[button(one, attrs), press()], null])], () => { name.textContent = next; });
      assert.equal(said, `button "Delete" in "${first}" -> button "Delete" in "${next}"`);
    }
  }
  // A row whose buttons say what every other's do: one of them says another word, or is pressed.
  const rows = () => { const open = button("Open", { "aria-pressed": "false" }), control = button("Open"); return { open, control, row: [[open, control], control] }; };
  let one = rows();
  assert.equal(after([one.row, rows().row, rows().row], () => { one.open.textContent = "Close"; }), 'button "Open" in "Open" -> button "Open" in "Close"');
  one = rows();
  assert.equal(after([one.row, rows().row], () => { one.open.attrs["aria-pressed"] = "true"; }), 'button "Open" in "Open" -> button "Open" in "Open" with something else beside it');
  // A change elsewhere in a named row also needs a fresh number.
  const follow = button("Follow"), mute = button("Mute");
  assert.match(after([[["Ada", follow, mute], mute], [["Grace", button("Follow"), button("Mute")], null]], () => { follow.textContent = "Following"; }), / -> /);
});

test("rows that begin alike are told apart by all they say", () => {
  const span = (text) => make("span", {}, text), drop = "Delete";
  // The same status under another number.
  let control = button(drop), id = span("#12");
  assert.equal(after([[[id, span("Open"), control], control], [[span("#13"), span("Open"), button(drop)], null]], () => { id.textContent = "#13"; }, "table", "tr"), 'button "Delete" in "#12 Open" -> button "Delete" in "#13 Open"');
  // A name that gets a number another row has.
  control = button(drop); id = says("Untitled");
  assert.equal(after([[[id, control], control], [["Untitled (2)", button(drop)], null]], () => { id.textContent = "Untitled (2)"; }), 'button "Delete" in "Untitled" -> button "Delete" in "Untitled (2)"');
  control = button(drop); id = says("Untitled");
  assert.match(after([[[id, control], control]], () => { id.textContent = "Untitled (2)"; }), / -> /);
  // Two goods at one price, by name and by picture.
  control = button("Buy"); id = span("Tea");
  assert.equal(after([[[span("4.50"), id, control], control], [[span("4.50"), span("Milk"), button("Buy")], null]], () => { id.textContent = "Milk"; }), 'button "Buy" in "4.50 Tea" -> button "Buy" in "4.50 Milk"');
  const picture = (name) => make("img", { attrs: { src: `/${name}.png` } });
  control = button("Buy"); id = picture("tea");
  assert.equal(after([[[id, span("4.50"), control], control], [[picture("milk"), span("4.50"), button("Buy")], null]], () => { id.attrs.src = "/milk.png"; }), 'button "Buy" in "4.50" -> button "Buy" in "4.50" with something else beside it');
  // What a picture is called is a text.
  const named = (name) => make("img", { attrs: { src: "/face.png", alt: name } });
  control = button("Call"); id = named("Ada");
  assert.equal(after([[[id, control], control], [[named("Grace"), button("Call")], null]], () => { id.attrs.alt = "Mary"; }), 'button "Call" in "Ada" -> button "Call" in "Mary"');
  // One that is alike only now is in doubt.
  control = button(drop); id = span("Tea"); const kind = span("Green"), other = span("Coffee");
  assert.match(after([[[id, kind, control], control], [[other, span("Black"), button(drop)], null]], () => { other.textContent = "Tea"; kind.textContent = "White"; }), / -> /);
});

test("a card made of plain parts is a row like any other, also around a list of its own", () => {
  const span = (text) => make("span", {}, text);
  for (const inner of [(control) => control, (control) => make("div", {}, make("div", { attrs: { class: "btn" } }, button("Print")), make("div", { attrs: { class: "btn" } }, control))]) {
    const id = span("1001"), control = button("Pay");
    const card = (number, press) => [[make("div", {}, span("Order"), number), inner(press)], press];
    assert.match(after([card(id, control), card(span("1002"), button("Pay"))], () => { id.textContent = "1002"; }, "div", "div"), /^button "Pay" in "Order 1001.*" -> button "Pay" in "Order 1002.*"$/);
  }
  // A lone one.
  const order = span("Order 1001"), pay = button("Pay");
  assert.equal(after([[[order, pay], pay]], () => { order.textContent = "Order 1002"; }, "div", "div"), 'button "Pay" in "Order 1001" -> button "Pay" in "Order 1002"');
  // The card is the link itself.
  const id = span("1001"), link = make("a", {}, span("Order"), id);
  assert.equal(after([[[link], link], [[make("a", {}, span("Order"), span("1002"))], null]], () => { id.textContent = "1002"; }, "div", "div"), 'a "Order 1001" -> a "Order 1002"');
  // One good of one order, once the order is another one.
  const bought = span("Order 1001"), remove = button("Remove");
  const goods = (press) => make("ul", {}, make("li", {}, "Milk", press), make("li", {}, "Eggs", button("Remove")));
  assert.equal(after([[[bought, goods(remove)], remove], [[span("Order 1002"), make("ul", {}, make("li", {}, "Bread", button("Remove")))], null]], () => { bought.textContent = "Order 1003"; }), 'button "Remove" in "Order 1001 Milk Eggs" -> button "Remove" in "Order 1003 Milk Eggs"');
});

test("a row that only its fields tell apart is what stands in them, which is not said", () => {
  const input = (value, more) => make("input", { type: "text", value, ...more });
  const rows = (one, ...others) => { const control = button("Delete"); return [[[one, control], control], ...others.map((other) => [[other, button("Delete")], null])]; };
  const other = 'button "Delete" -> button "Delete" with something else beside it';
  for (const make_ of [(value) => input(value), (value) => make("textarea", { value }), (value) => make("div", { isContentEditable: true }, value)]) {
    const set = (field, value) => { if (field.isContentEditable) field.textContent = value; else field.value = value; };
    let field = make_("Milk");
    assert.equal(after(rows(field, make_("Eggs")), () => set(field, "Eggs")).replaceAll(' in "Delete"', ""), other);
    // Typed in, and the button beside it pressed; and with a second field typed in after it, between two presses.
    field = make_("Milk");
    assert.equal(after(rows(field, make_("Eggs")), ({ focus }) => { focus(field); set(field, "Oat milk"); }, "ul", "li", true), "goes on");
    field = make_("Milk");
    assert.equal(after(rows(field, make_("Eggs")), ({ focus, press }) => { focus(field); set(field, "Oat milk"); press(); focus(null); }), other);
    field = make_("Milk");
    assert.equal(after(rows(field, make_("Eggs")), ({ focus, press }) => { focus(field); set(field, "Oat milk"); press(); focus(null); set(field, "Eggs"); }), other);
  }
  // A password's or a card's is not looked at.
  for (const more of [{ type: "password" }, { attrs: { autocomplete: "cc-number" } }, { attrs: { autocomplete: "one-time-code" } }]) {
    const field = input("one", more);
    Object.defineProperty(field, "value", { get: () => { throw new Error("read"); } });
    assert.equal(after(rows(field, input("Eggs")), () => {}), "goes on");
  }
  // An unfocused change in a named row also refuses.
  const amount = input("1"), control = button("Add");
  assert.match(after([[["Milk", amount, control], control], [["Eggs", input("1"), button("Add")], null]], () => { amount.value = "2"; }), / -> /);
});

test("what an input's button says is a button's words", () => {
  const press = (value) => make("input", { type: "submit", value });
  let one = press("Delete Milk");
  assert.equal(after([[[one], one], [[press("Delete Eggs")], null]], () => { one.value = "Delete Eggs"; }), 'input "Delete Milk" -> input "Delete Eggs"');
  one = make("input", { type: "button", value: "Milk" });
  const control = press("Delete");
  assert.equal(after([[[one, control], control], [[make("input", { type: "button", value: "Eggs" }), press("Delete")], null]], () => { one.value = "Eggs"; }), 'input "" in "Milk" -> input "" in "Eggs"');
});

test("a row inside a row is asked for the one around it once its own name stands elsewhere too", () => {
  const span = (text) => make("span", {}, text);
  const card = (number, goods, press = button("Remove")) => [[make("div", {}, span("Order"), number), make("ul", {}, make("li", {}, goods, press), make("li", {}, "Tea", button("Remove")))], press];
  const first = span("1001"), second = span("1002"), goods = says("Bread"), remove = button("Remove");
  // Another order with milk comes on top, and the page writes the first into the second card.
  assert.match(after([card(first, "Milk", remove), card(second, goods)], () => { first.textContent = "1003"; second.textContent = "1001"; goods.textContent = "Milk"; }), /^button "Remove" in "Order 1001.*" -> button "Remove" in "Order 1003.*"$/);
});

test("a row known by its first text is another one where its links lead elsewhere", () => {
  const link = make("a", { attrs: { href: "/orders/1" } }, "Details"), pay = button("Pay"), said = make("span", {}, "Hello");
  const rows = () => [[["Ada", link, said, pay], pay], [["Grace", make("a", { attrs: { href: "/orders/2" } }, "Details"), button("Pay")], null]];
  assert.match(after(rows(), () => { said.textContent = "typing…"; }), / -> /);
  assert.match(after(rows(), () => { link.attrs.href = "/orders/3"; }), / -> /);
});

test("a long list contributes to the identity of the enclosing part", () => {
  const send = button("Send"), message = (text) => make("div", { attrs: { class: "message" } }, make("a", { attrs: { href: `/${text}` } }, "Ada"), make("span", {}, text));
  const messages = Array.from({ length: 9 }, (_, at) => message(`message ${at}`)), who = make("h2", {}, "Ada");
  const chat = [[who, make("div", {}, ...messages), make("div", {}, make("input", { type: "text", value: "" }), send)], send];
  const beside = [[make("h2", {}, "Ada"), make("div", {}, "Her page"), make("div", {}, "Her pictures")], null];
  assert.match(after([chat, beside], () => { messages[0].childNodes[1].textContent = "a new one"; messages[0].childNodes[0].attrs.href = "/new"; }, "div", "div"), / -> /);
  assert.match(after([chat, beside], () => { who.textContent = "Grace"; }, "div", "div"), / -> /);
});

test("a link that is only a picture is where it leads and what it shows", () => {
  for (const change of [(link) => { link.attrs.href = "/2"; }, (link) => { link.children[0].attrs.src = "/2.png"; }]) {
    const picture = (at) => make("a", { attrs: { href: `/${at}` } }, make("img", { attrs: { src: `/${at}.png` } }));
    const link = picture(1);
    assert.equal(after([[[link], link], [[picture(3)], null]], () => change(link)), 'a "" -> a "" with something else beside it');
  }
});

test("the title of a drawing in the page is not its row's name", () => {
  const icon = make("svg", {}, make("title", {}, "Loading")), name = make("span", {}, "Milk"), press = button("Delete");
  icon.tagName = "svg";
  const change = (what, text) => after([[[icon, name, press], press]], () => { what.textContent = text; });
  assert.equal(change(icon.children[0], "Done"), "goes on");
  assert.equal(change(name, "Eggs"), 'button "Delete" in "Milk" -> button "Delete" in "Eggs"');
});

const counter = () => { const count = make("b", {}, "1"); const more = make("button", {}, "+"); return { press: more, row: make("li", {}, "Milk ", make("button", {}, "−"), count, more), after: () => { count.textContent = "2"; } }; };
for (const [name, build] of [
  ["the + of a cart's counter, pressed twice", counter],
  ["the + of a counter that stands before the name", () => { const count = make("span", {}, "1"), more = make("button", {}, "+"); return { press: more, row: make("li", {}, make("button", {}, "−"), count, more, make("span", {}, "Milk")), after: () => { count.textContent = "2"; } }; }],
  ["Comment after Like in one post", () => { const likes = make("span", {}, "3 likes"), comment = make("button", {}, "Comment"); return { press: comment, row: make("li", {}, make("a", {}, "Ada"), make("p", {}, "A walk by the sea"), make("button", {}, "Like"), likes, comment), after: () => { likes.textContent = "4 likes"; } }; }],
  ["a contact who begins to type, with a message more", () => { const badge = make("span", {}, "2"), said = make("span", {}, "See you there"), call = make("button", {}, "Call"); return { press: call, row: make("li", {}, make("span", {}, "Ada"), said, badge, call), after: () => { said.textContent = "typing…"; badge.textContent = "3"; } }; }],
  ["Save beside a cell that was just typed in", () => { const cell = make("td", { isContentEditable: true, attrs: { contenteditable: "" } }, "12 g"), save = make("button", {}, "Save"); return { press: save, cell, row: make("tr", {}, cell, make("td", {}, "Milk"), make("td", {}, save)), after: () => { cell.textContent = "14 g"; } }; }],
  ["a row with a live price", () => { const price = make("td", {}, "61,204.10"), buy = make("button", {}, "Buy"); return { press: buy, row: make("tr", {}, make("td", {}, "Bitcoin"), price, make("td", {}, buy)), after: () => { price.textContent = "61,209.80"; } }; }],
  ["a timer", () => { const left = make("span", {}, "4:59"), stop = make("button", {}, "Stop"); return { press: stop, row: make("li", {}, "Boil eggs", left, stop), after: () => { left.textContent = "4:58"; } }; }],
  ["a download with its progress first", () => { const done = make("span", {}, "45%"), cancel = make("button", {}, "Cancel"); return { press: cancel, row: make("li", {}, done, make("span", {}, "holiday.zip"), cancel), after: () => { done.textContent = "46%"; } }; }],
]) {
  test(name, () => {
    const { press, row, after, cell } = build();
    const p = page(row, make(row.tagName.toLowerCase(), {}, "Another", button("Open")));
    const at = p.number(press);
    if (cell) p.focus(cell);
    after();
    if (name.startsWith("a contact")) again(p, at, "Call");
    else {
      assert.equal(p.now(at)?.changed, undefined);
      assert.equal(p.now(at).tag, "BUTTON");
      assert.equal(p.number(press) === at, !cell);
    }
    // A twin makes a changing amount ambiguous. The twin editor is unfocused.
    const twin = build(), both = page(twin.row, build().row), of = both.number(twin.press);
    twin.after();
    assert.ok(both.now(of).changed);
  });
}

test("a row that stays what it is keeps its button's number when the ones beside it go", () => {
  const rows = ["Bread", "Milk"].map((name) => { const press = make("button", {}, "Delete"); return { press, row: make("div", {}, make("span", {}, name), press) }; });
  const { number, now } = page(...rows.map(({ row }) => row));
  const milk = number(rows[1].press);
  drop(rows[0].row);
  assert.equal(now(milk).name, "Delete");
  assert.equal(number(rows[1].press), milk);
});

test("the label of a file field, and what is in it, opens the file chooser as the field does", () => {
  const box = { x: 10, y: 20, width: 60, height: 20 };
  const file = Object.assign(element("input", box), { type: "file" });
  const inside = element("p", box, { text: "Upload" });
  const label = Object.assign(element("label", box, { children: [inside] }), { control: file });
  for (const one of [label, inside]) one.closest = (what) => (what === "label" ? label : null);
  const body = element("body", { x: 0, y: 0, width: 800, height: 600 }, { children: [label] });
  const nodes = run(collectNodes, { document: { body }, window: view })();
  assert.deepEqual(nodes.filter((node) => node.inputType === "file").map((node) => node.tag).sort().join(), "LABEL,P");
  assert.equal(run(fieldFactsBySelector, { document: { querySelector: () => label } })("label").file, true);
});

// A refusal is itself the next look. No retry is made for the agent.
function again(p, index, word) {
  const result = p.now(index);
  assert.ok(result?.changed && !result.at, "no click point for a different row");
  let message;
  assert.throws(() => placeOfNode(result, index), error => {
    message = error.message;
    return error.code === "element_not_found";
  });
  const next = Number(message.match(new RegExp('\\[(\\d+)\\] button "' + word + '"'))?.[1]);
  assert.ok(Number.isInteger(next) && next !== index, message);
  assert.ok(p.now(next)?.at, "the current number works without another snapshot");
  assert.equal(p.now(index)?.at, undefined);
  return message;
}

test("eight linked products still identify the order of its Pay button", () => {
  for (const n of [7, 8, 40]) {
    const order = id => {
      const products = Array.from({ length: n }, (_, i) => make("a", { attrs: { href: "/orders/" + id + "/" + i } }, "Product " + i));
      const pay = button("Pay");
      return { pay, products, card: make("li", {}, make("h2", {}, "Order"), make("ul", {}, ...products.map(a => make("li", {}, a))), pay) };
    };
    const a = order(1), b = order(2), p = page(make("ul", {}, a.card, b.card));
    const at = p.number(a.pay);
    a.products[n - 1].attrs.href = "/orders/3/item";
    again(p, at, "Pay");
  }
});

test("a unique inner item cannot excuse a different order link", () => {
  const remove = button("Remove"), link = make("a", { attrs: { href: "/orders/1" } }, "Order");
  const p = page(make("ul", {}, make("li", {}, link, make("ul", {}, make("li", {}, "Milk", remove))),
    make("li", {}, make("a", { attrs: { href: "/orders/2" } }, "Order"), make("ul", {}, make("li", {}, "Tea", button("Remove"))))));
  const at = p.number(remove);
  link.attrs.href = "/orders/3";
  again(p, at, "Remove");
});

test("an unrelated press, even a refused one, cannot remember a focused field for later", () => {
  for (const refused of [false, true]) {
    const field = make("input", { type: "text", value: "Milk" }), other = make("input", { type: "text", value: "Eggs" });
    const del = button("Delete"), help = button("Help");
    const p = page(make("ul", {}, make("li", {}, field, del), make("li", {}, other, button("Delete"))), help);
    const h = p.number(help);
    p.focus(field);
    if (refused) help.textContent = "More";
    assert.equal(Boolean(p.now(h).changed), refused);
    p.focus(null);
    field.value = "Eggs"; other.value = "Milk";
    const at = p.number(del);
    field.value = "Milk"; other.value = "Eggs";
    assert.doesNotMatch(again(p, at, "Delete"), /Milk|Eggs/);
  }
});

test("protected regions never supply snapshot names, row text, diagnostics or saved words", () => {
  for (const attrs of [{ autocomplete: "cc-number" }, { style: "-webkit-text-security: disc" }, { type: "password" }, { payment: true }]) {
    const tag = attrs.type ? "input" : "div";
    const secret = make(tag, { attrs: { ...attrs, "aria-label": "private sample" }, type: attrs.type, isContentEditable: tag === "div" }, make("span", {}, "private sample"));
    if (attrs.payment) secret.ownerDocument = { location: { hostname: "js.stripe.com" } };
    Object.defineProperty(secret, "value", { get() { throw new Error("read a protected value"); } });
    const edit = button("Edit"), p = page(make("li", {}, "Public", secret, edit));
    const at = p.number(edit);
    assert.doesNotMatch(JSON.stringify(p.collect()), /private sample/);
    edit.textContent = "Save";
    assert.doesNotMatch(again(p, at, "Save"), /private sample/);
    assert.doesNotMatch(JSON.stringify([...p.context.openskyNumbered.items]), /private sample/);
  }
});

test("number records hold no strong reference to detached controls, fields or rows", () => {
  const field = make("input", { hidden: true, value: "sample" }), del = button("Delete");
  const row = make("li", {}, field, del), p = page(row);
  p.number(del);
  drop(field); drop(row);
  const seen = new Set();
  function inspect(value) {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    assert.notEqual(value.nodeType, 1, "retained a DOM element");
    for (const item of Object.values(value)) inspect(item);
  }
  for (const record of p.context.openskyNumbered.items.values()) inspect(record);
});

test("whole text and field marks include the middle and end of long values", () => {
  for (const input of [true, false]) {
    const value = "a".repeat(1500) + "b".repeat(1500);
    const field = input ? make("input", { value }) : make("span", {}, value);
    const edit = button("Edit"), p = page(make("li", {}, field, edit)), at = p.number(edit);
    field[input ? "value" : "textContent"] = value.slice(0, 1500) + "c" + value.slice(1501);
    again(p, at, "Edit");
  }
});

test("ordinary pages need one initial look and at most one inline refresh", t => {
  for (const [task, before, after, action, refresh] of [
    ["mail list", "Morning news", "Afternoon news", "Archive", true],
    ["shop", "$12.00", "$12.30", "Buy", false],
    ["chat", "Hello", "Typing", "Send", true],
    ["editable list", "Tea", "Green tea", "Save", false],
    ["table", "12:02", "12:03", "Open", false],
  ]) {
    const editable = task === "editable list", table = task === "table";
    const detail = editable ? make("input", { value: before }) : make(table ? "td" : "span", {}, before);
    const press = button(action);
    const p = page(make(table ? "tr" : "li", {}, make(table ? "td" : "span", {}, "Ada"), detail, press));
    const n = p.number(press);
    if (editable) { p.focus(detail); detail.value = after; } else detail.textContent = after;
    if (refresh) again(p, n, action);
    else assert.ok(p.now(n)?.at, task);
    t.diagnostic(task + " looks: 1 explicit, " + Number(refresh) + " inline");
  }
});

test("a replacement button gets a live number, a detached number stays retired", () => {
  const remove = button("Remove"), row = make("li", {}, "Tea", remove);
  const p = page(row), n = p.number(remove), next = button("Remove");
  drop(remove);
  row.children.push(next); row.childNodes.push(next); next.parentElement = row;
  again(p, n, "Remove");
  drop(next);
  row.children.push(remove); row.childNodes.push(remove); remove.isConnected = true;
  assert.notEqual(p.number(remove), n);
});

test("a group around two lists keeps its own heading and links", () => {
  const pay = button("Pay"), order = make("a", { attrs: { href: "/order/1" } }, "Order");
  const group = make("section", {}, order, make("ul", {}, make("li", {}, "Milk", pay)), make("ul", {}, make("li", {}, "Fees", button("Open"))));
  const p = page(group), n = p.number(pay);
  order.attrs.href = "/order/2";
  again(p, n, "Pay");
});

test("a refused mail number includes the moved message's current Archive number", () => {
  const first = make("span", {}, "Flowers"), second = make("span", {}, "Trees"), archive = button("Archive");
  const p = page(make("ul", {}, make("li", {}, first, archive), make("li", {}, second, button("Archive"))));
  const n = p.number(archive);
  first.textContent = "Trees"; second.textContent = "Flowers";
  const message = again(p, n, "Archive");
  const current = message.match(/\[(\d+)\] button "Archive" in "Flowers"/);
  assert.ok(current, message);
  assert.ok(p.now(Number(current[1])).at);
});

test("a masked field, its descendants and payment-frame text stay out of HTML and names", () => {
  const masked = field("div", { "aria-label": "sample-hidden" }, { text: "sample-hidden" });
  const child = field("span", {}, { text: "sample-hidden" });
  masked.children.push(child); child.parentElement = masked;
  const payment = field("section", { title: "sample-hidden" }, { text: "sample-hidden" });
  payment.ownerDocument = { location: { hostname: "js.stripe.com" } };
  const body = make("body", {}, masked, payment);
  body.attributes = [];
  const ctx = { document: { body, documentElement: body }, getComputedStyle: node => ({ webkitTextSecurity: node === masked ? "disc" : "none" }) };
  assert.doesNotMatch(JSON.stringify(run(collectNodes, ctx)()), /sample-hidden/);
  assert.doesNotMatch(run(serializeDocument, ctx)(), /sample-hidden/);
});

test("a protected region inside an editor is never read for a mark", () => {
  const card = make("span", { attrs: { autocomplete: "cc-number" } }, "private");
  Object.defineProperty(card, "textContent", { get() { throw new Error("read a protected descendant"); } });
  const editor = make("div", { isContentEditable: true, attrs: { contenteditable: "" } }, "Draft", card);
  const send = button("Send"), p = page(make("li", {}, editor, send));
  assert.ok(p.now(p.number(send)).at);
});

test("a change beside a price in a nested row always refuses", () => {
  const price = make("span", {}, "$4.50"), print = button("Print"), buy = button("Buy");
  const p = page(make("li", {}, "Tea", price, print, buy));
  const at = p.number(buy);
  price.textContent = "$4.80"; print.attrs["aria-pressed"] = "true";
  again(p, at, "Buy");
});

test("other lists reaching the same length do not become rows around a cart counter", () => {
  const count = counter(), item = () => make("li", {}, "Other", button("Remove")), last = item();
  const body = make("body", {}, make("ul", {}, count.row, item()), make("ul", {}, item(), item(), last));
  const collect = run(collectNodes, { document: { body }, window: view });
  const n = collect().find(x => x.name === "+").index;
  drop(last);
  count.after();
  assert.ok(collect(n)[0].at);
});

test("no silent acceptance of changed digits in the name before a count", () => {
  const label = make("span", {}, "Order 124 (3)"), pay = button("Pay");
  const p = page(make("li", {}, label, pay)), n = p.number(pay);
  label.textContent = "Order 125 (4)";
  again(p, n, "Pay");
});

test("a list's own name and the row's parent still count when all children are rows", () => {
  for (const move of [false, true]) {
    const pay = button("Pay"), row = make("li", {}, "Tea", pay);
    const list = make("ul", { attrs: { "aria-label": "East" } }, row);
    const other = make("ul", { attrs: { "aria-label": "West" } }, make("li", {}, "Milk", button("Pay")));
    const p = page(list, other), n = p.number(pay);
    if (move) {
      list.children.length = list.childNodes.length = 0;
      other.children.push(row); other.childNodes.push(row); row.parentElement = other;
    } else list.attrs["aria-label"] = "North";
    again(p, n, "Pay");
  }
});

test("switching which of two names is visible changes the row", () => {
  const a = make("span", {}, "Tea"), b = make("span", { hidden: true }, "Milk"), pay = button("Pay");
  const p = page(make("li", {}, a, b, pay)), n = p.number(pay);
  a.hidden = true; b.hidden = false;
  again(p, n, "Pay");
});

test("hiding a neighbouring action gives the whole form fresh numbers", () => {
  const save = button("Save"), later = button("Later"), field = make("input", { type: "text", attrs: { "aria-label": "Name" } });
  const p = page(make("div", {}, save, later, field)), at = p.number(save), prior = p.number(field);
  later.hidden = true;
  const message = again(p, at, "Save");
  const next = Number(message.match(/\[(\d+)\] input "Name"/)?.[1]);
  assert.ok(Number.isInteger(next) && next !== prior);
  assert.ok(p.now(next).takesText);
});
