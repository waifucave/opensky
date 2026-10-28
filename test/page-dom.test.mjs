import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { collectNodes, paragraphMentions, selectorPoint } from "../src/browser/page-dom.mjs";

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
