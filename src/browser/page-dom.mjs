/** Page-world helpers. Playwright serializes these functions, so each one is self-contained. */

export function collectNodes() {
  const root = document.body || document.documentElement;
  const nodes = [];
  const rank = (element) => {
    const role = element.getAttribute && element.getAttribute("role");
    if (element.tagName === "MAIN" || element.tagName === "ARTICLE" || role === "main") return 0;
    return 1;
  };
  const childElements = (element) => {
    const list = [];
    const push = (node) => {
      if (node && node.nodeType === 1 && node.tagName !== "WINTER-AGENT-OVERLAY") list.push(node);
    };
    if (element.shadowRoot) {
      for (const child of element.shadowRoot.children) push(child);
    }
    for (const child of element.children) push(child);
    list.sort((a, b) => rank(a) - rank(b));
    return list;
  };
  const visit = (element, depth) => {
    if (!element || element.nodeType !== 1 || nodes.length >= 2000) return;
    if (element.tagName === "WINTER-AGENT-OVERLAY") return;
    const rect = element.getBoundingClientRect();
    nodes.push({
      index: nodes.length,
      role: element.getAttribute("role") || element.tagName.toLowerCase(),
      name: element.getAttribute("aria-label") || (element.innerText || "").trim().slice(0, 80),
      depth,
      bounds: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    });
    for (const child of childElements(element)) visit(child, depth + 1);
  };
  if (root) visit(root, 0);
  return nodes;
}

export function selectorPoint(selector) {
  const queryDeep = (node, sel) => {
    if (!node || !node.querySelector) return null;
    const found = node.querySelector(sel);
    if (found && found.tagName !== "WINTER-AGENT-OVERLAY") return found;
    const all = node.querySelectorAll("*");
    for (const element of all) {
      if (element.shadowRoot) {
        const inner = queryDeep(element.shadowRoot, sel);
        if (inner) return inner;
      }
    }
    return null;
  };
  const element = queryDeep(document, selector);
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

export function serializeDocument() {
  const serialize = (node) => {
    if (!node) return "";
    if (node.nodeType === 3) return node.textContent ?? "";
    if (node.nodeType !== 1) return "";
    if (node.tagName === "WINTER-AGENT-OVERLAY") return "";
    const attrs = [...node.attributes].map((attr) => ` ${attr.name}="${String(attr.value).replaceAll('"', "&quot;")}"`).join("");
    const children = [...node.childNodes].map(serialize).join("");
    const shadow = node.shadowRoot
      ? `<template shadowrootmode="open">${[...node.shadowRoot.childNodes].map(serialize).join("")}</template>`
      : "";
    const tag = node.tagName.toLowerCase();
    return `<${tag}${attrs}>${shadow}${children}</${tag}>`;
  };
  // outerHTML omits open shadow roots; the template above keeps them in the returned markup.
  return document.documentElement ? serialize(document.documentElement) : "";
}
