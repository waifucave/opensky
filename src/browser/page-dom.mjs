/** Page-world helpers. Playwright serializes these functions, so each one is self-contained.
 *
 *  The secure-field rule is written into each helper that needs it (a serialized helper cannot share a
 *  closure): a password input, an `autocomplete` password / one-time-code / card field, or any text entry
 *  in a payment provider's frame. Its value is never returned, and typing into one is refused by the tab
 *  code that asks `focusedSecureField` first. */

export function fieldFactsBySelector(selector) {
  const isSecure = (element) => {
    const tag = element.tagName;
    if (tag === "INPUT" && String(element.type || "").toLowerCase() === "password") return true;
    const tokens = String(element.getAttribute && element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (tokens.some((t) => t === "current-password" || t === "new-password" || t === "one-time-code" || t.startsWith("cc-"))) return true;
    const host = String((element.ownerDocument && element.ownerDocument.location && element.ownerDocument.location.hostname) || (typeof location !== "undefined" ? location.hostname : "")).toLowerCase();
    const paymentHosts = ["stripe.com", "stripe.network", "braintreegateway.com", "braintree-api.com", "adyen.com", "adyenpayments.com", "checkout.com", "paypal.com", "paypalobjects.com", "squareup.com", "squarecdn.com", "recurly.com", "chargebee.com", "klarna.com", "spreedly.com", "authorize.net", "worldpay.com", "globalpay.com", "pay.google.com", "payments.amazon.com", "afterpay.com", "affirm.com"];
    if (!paymentHosts.some((h) => host === h || host.endsWith("." + h))) return false;
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") return ["", "text", "search", "email", "url", "tel", "number", "password", "date", "datetime-local", "month", "week", "time"].includes(String(element.type || "").toLowerCase());
    return Boolean(element.isContentEditable);
  };
  const findBySelector = (sel) => {
    try {
      const light = document.querySelector(sel);
      if (light) return light;
    } catch { /* fall through to the pierced walk */ }
    let found = null;
    const walk = (root) => {
      for (const child of root.children || []) {
        if (found) return;
        try { if (child.matches && child.matches(sel)) { found = child; return; } } catch { /* keep walking */ }
        if (child.shadowRoot) walk(child.shadowRoot);
      }
    };
    walk(document);
    return found;
  };
  const element = findBySelector(selector);
  if (!element) return null;
  const tag = element.tagName;
  const type = String(element.type || "").toLowerCase();
  return {
    secure: isSecure(element),
    select: tag === "SELECT",
    file: tag === "INPUT" && type === "file",
    picker: tag === "SELECT" || (tag === "INPUT" && (["date", "time", "datetime-local", "month", "week", "color"].includes(type) || type === "file")),
    editable: Boolean(element.isContentEditable) && tag !== "SELECT",
  };
}

export function setFieldBySelector(selector, value, mode) {
  // Playwright passes one argument to evaluate. The two browser attaches call this directly.
  if (arguments.length === 1 && Array.isArray(selector)) [selector, value, mode] = selector;
  const isSecure = (element) => {
    const tag = element.tagName;
    if (tag === "INPUT" && String(element.type || "").toLowerCase() === "password") return true;
    const tokens = String(element.getAttribute && element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (tokens.some((t) => t === "current-password" || t === "new-password" || t === "one-time-code" || t.startsWith("cc-"))) return true;
    const host = String((element.ownerDocument && element.ownerDocument.location && element.ownerDocument.location.hostname) || (typeof location !== "undefined" ? location.hostname : "")).toLowerCase();
    const paymentHosts = ["stripe.com", "stripe.network", "braintreegateway.com", "braintree-api.com", "adyen.com", "adyenpayments.com", "checkout.com", "paypal.com", "paypalobjects.com", "squareup.com", "squarecdn.com", "recurly.com", "chargebee.com", "klarna.com", "spreedly.com", "authorize.net", "worldpay.com", "globalpay.com", "pay.google.com", "payments.amazon.com", "afterpay.com", "affirm.com"];
    if (!paymentHosts.some((h) => host === h || host.endsWith("." + h))) return false;
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") return ["", "text", "search", "email", "url", "tel", "number", "password", "date", "datetime-local", "month", "week", "time"].includes(String(element.type || "").toLowerCase());
    return Boolean(element.isContentEditable);
  };
  const findBySelector = (sel) => {
    try {
      const light = document.querySelector(sel);
      if (light) return light;
    } catch { /* fall through to the pierced walk */ }
    let found = null;
    const walk = (root) => {
      for (const child of root.children || []) {
        if (found) return;
        try { if (child.matches && child.matches(sel)) { found = child; return; } } catch { /* keep walking */ }
        if (child.shadowRoot) walk(child.shadowRoot);
      }
    };
    walk(document);
    return found;
  };
  const applySet = (element, val, how) => {
    const tag = element.tagName;
    const type = String(element.type || "").toLowerCase();
    const setNative = (el, v) => {
      let proto = Object.getPrototypeOf(el);
      while (proto) {
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) { setter.call(el, v); return; }
        proto = Object.getPrototypeOf(proto);
      }
      el.value = v;
    };
    const fire = () => {
      if (typeof Event !== "undefined" && element.dispatchEvent) {
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      }
    };
    const pickOption = (el, v) => {
      const options = [...(el.options || [])];
      const opt = options.find((o) => o.value === v || o.text === v || o.label === v);
      if (!opt) return "missing-option";
      setNative(el, opt.value);
      return "ok";
    };
    if (mode === "select") {
      if (tag !== "SELECT") return "not-select";
      const picked = pickOption(element, val);
      if (picked === "ok") fire();
      return picked;
    }
    if (tag === "SELECT") {
      const picked = pickOption(element, val);
      if (picked === "ok") fire();
      return picked;
    }
    if (tag === "INPUT" && type === "file") return "file";
    if (tag === "TEXTAREA" || (tag === "INPUT" && ["", "text", "search", "email", "url", "tel", "number", "password", "date", "datetime-local", "month", "week", "time", "color"].includes(type))) {
      setNative(element, val);
      fire();
      return "ok";
    }
    if (element.isContentEditable) return "editable";
    return "not-field";
  };
  const found = findBySelector(selector);
  if (!found) return "missing";
  if (isSecure(found)) return "secure";
  return applySet(found, value, mode);
}

export function setFieldAtPoint(x, y, value, mode) {
  if (arguments.length === 1 && Array.isArray(x)) [x, y, value, mode] = x;
  const isSecure = (element) => {
    const tag = element.tagName;
    if (tag === "INPUT" && String(element.type || "").toLowerCase() === "password") return true;
    const tokens = String(element.getAttribute && element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (tokens.some((t) => t === "current-password" || t === "new-password" || t === "one-time-code" || t.startsWith("cc-"))) return true;
    const host = String((element.ownerDocument && element.ownerDocument.location && element.ownerDocument.location.hostname) || (typeof location !== "undefined" ? location.hostname : "")).toLowerCase();
    const paymentHosts = ["stripe.com", "stripe.network", "braintreegateway.com", "braintree-api.com", "adyen.com", "adyenpayments.com", "checkout.com", "paypal.com", "paypalobjects.com", "squareup.com", "squarecdn.com", "recurly.com", "chargebee.com", "klarna.com", "spreedly.com", "authorize.net", "worldpay.com", "globalpay.com", "pay.google.com", "payments.amazon.com", "afterpay.com", "affirm.com"];
    if (!paymentHosts.some((h) => host === h || host.endsWith("." + h))) return false;
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") return ["", "text", "search", "email", "url", "tel", "number", "password", "date", "datetime-local", "month", "week", "time"].includes(String(element.type || "").toLowerCase());
    return Boolean(element.isContentEditable);
  };
  const applySet = (element, val, how) => {
    const tag = element.tagName;
    const type = String(element.type || "").toLowerCase();
    const setNative = (el, v) => {
      let proto = Object.getPrototypeOf(el);
      while (proto) {
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) { setter.call(el, v); return; }
        proto = Object.getPrototypeOf(proto);
      }
      el.value = v;
    };
    const fire = () => {
      if (typeof Event !== "undefined" && element.dispatchEvent) {
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      }
    };
    const pickOption = (el, v) => {
      const options = [...(el.options || [])];
      const opt = options.find((o) => o.value === v || o.text === v || o.label === v);
      if (!opt) return "missing-option";
      setNative(el, opt.value);
      return "ok";
    };
    if (mode === "select") {
      if (tag !== "SELECT") return "not-select";
      const picked = pickOption(element, val);
      if (picked === "ok") fire();
      return picked;
    }
    if (tag === "SELECT") {
      const picked = pickOption(element, val);
      if (picked === "ok") fire();
      return picked;
    }
    if (tag === "INPUT" && type === "file") return "file";
    if (tag === "TEXTAREA" || (tag === "INPUT" && ["", "text", "search", "email", "url", "tel", "number", "password", "date", "datetime-local", "month", "week", "time", "color"].includes(type))) {
      setNative(element, val);
      fire();
      return "ok";
    }
    if (element.isContentEditable) return "editable";
    return "not-field";
  };
  let element = document.elementFromPoint ? document.elementFromPoint(x, y) : null;
  while (element && element.shadowRoot && element.shadowRoot.elementFromPoint) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner) break;
    element = inner;
  }
  if (!element) return "missing";
  if (isSecure(element)) return "secure";
  return applySet(element, value, mode);
}

export function focusedSecureField() {
  const secureAutocomplete = (token) => token === "current-password" || token === "new-password" || token === "one-time-code" || token.startsWith("cc-");
  const isTextEntry = (element) => {
    const tag = element.tagName;
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") return ["", "text", "search", "email", "url", "tel", "number", "password", "date", "datetime-local", "month", "week", "time"].includes(String(element.type || "").toLowerCase());
    return Boolean(element.isContentEditable);
  };
  const isSecure = (element) => {
    const tag = element.tagName;
    if (tag === "INPUT" && String(element.type || "").toLowerCase() === "password") return true;
    const tokens = String(element.getAttribute && element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (tokens.some(secureAutocomplete)) return true;
    const host = String((element.ownerDocument && element.ownerDocument.location && element.ownerDocument.location.hostname) || (typeof location !== "undefined" ? location.hostname : "")).toLowerCase();
    const paymentHosts = ["stripe.com", "stripe.network", "braintreegateway.com", "braintree-api.com", "adyen.com", "adyenpayments.com", "checkout.com", "paypal.com", "paypalobjects.com", "squareup.com", "squarecdn.com", "recurly.com", "chargebee.com", "klarna.com", "spreedly.com", "authorize.net", "worldpay.com", "globalpay.com", "pay.google.com", "payments.amazon.com", "afterpay.com", "affirm.com"];
    const inPaymentFrame = paymentHosts.some((h) => host === h || host.endsWith("." + h));
    return inPaymentFrame && isTextEntry(element);
  };
  let element = document.activeElement;
  while (element && element.shadowRoot && element.shadowRoot.activeElement) element = element.shadowRoot.activeElement;
  if (!element || element === document.body || element === document.documentElement) return document.designMode === "on" || (element && element.isContentEditable) ? "" : "none";
  if (element.tagName === "IFRAME" || element.tagName === "FRAME") return "frame";
  return isSecure(element) ? "secure" : "";
}

export function collectNodes(onlyIndex) {
  const isSecure = (element) => {
    const tag = element.tagName;
    if (tag === "INPUT" && String(element.type || "").toLowerCase() === "password") return true;
    const tokens = String(element.getAttribute && element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (tokens.some((t) => t === "current-password" || t === "new-password" || t === "one-time-code" || t.startsWith("cc-"))) return true;
    const host = String((element.ownerDocument && element.ownerDocument.location && element.ownerDocument.location.hostname) || (typeof location !== "undefined" ? location.hostname : "")).toLowerCase();
    const paymentHosts = ["stripe.com", "stripe.network", "braintreegateway.com", "braintree-api.com", "adyen.com", "adyenpayments.com", "checkout.com", "paypal.com", "paypalobjects.com", "squareup.com", "squarecdn.com", "recurly.com", "chargebee.com", "klarna.com", "spreedly.com", "authorize.net", "worldpay.com", "globalpay.com", "pay.google.com", "payments.amazon.com", "afterpay.com", "affirm.com"];
    if (!paymentHosts.some((h) => host === h || host.endsWith("." + h))) return false;
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") return ["", "text", "search", "email", "url", "tel", "number", "password", "date", "datetime-local", "month", "week", "time"].includes(String(element.type || "").toLowerCase());
    return Boolean(element.isContentEditable);
  };
  // An act goes to a place in the window, so an element that is scrolled away is brought there first.
  const placeOf = (element) => {
    const rect = element.getBoundingClientRect();
    const across = typeof window !== "undefined" && window.innerWidth ? window.innerWidth : 1200;
    const down = typeof window !== "undefined" && window.innerHeight ? window.innerHeight : 800;
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    if ((x >= 0 && y >= 0 && x < across && y < down) || !element.scrollIntoView) return rect;
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return element.getBoundingClientRect();
  };
  const root = document.body || document.documentElement;
  const found = [];
  let order = 0;
  const skipTag = (element) => {
    const tag = element.tagName;
    return tag === "SCRIPT" || tag === "STYLE" || tag === "SVG" || tag === "NOSCRIPT" || tag === "TEMPLATE" || tag === "WINTER-AGENT-OVERLAY";
  };
  const hidden = (element) => {
    if (element.hidden || element.getAttribute("aria-hidden") === "true") return true;
    if (typeof getComputedStyle !== "function") return false;
    try {
      const style = getComputedStyle(element);
      return style.display === "none" || style.visibility === "hidden";
    } catch {
      return false;
    }
  };
  const interactive = (element) => {
    const tag = element.tagName;
    if (tag === "A" || tag === "BUTTON" || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "SUMMARY" || tag === "LABEL") return true;
    if (element.hasAttribute && element.hasAttribute("contenteditable")) return true;
    const role = element.getAttribute("role") || "";
    return /button|link|textbox|checkbox|radio|tab|menuitem|option|combobox|searchbox/.test(role);
  };
  const zone = (element) => {
    if (element.tagName === "H1") return 0;
    if (element.getAttribute && element.getAttribute("role") === "heading" && element.getAttribute("aria-level") === "1") return 0;
    let node = element;
    const seen = new Set();
    while (node && node.nodeType === 1 && !seen.has(node)) {
      seen.add(node);
      const role = node.getAttribute && node.getAttribute("role");
      const tag = node.tagName;
      if (tag === "MAIN" || tag === "ARTICLE" || role === "main") return 0;
      if (tag === "NAV" || tag === "HEADER" || tag === "FOOTER" || tag === "ASIDE" || role === "navigation" || role === "banner" || role === "contentinfo") return 2;
      const host = node.getRootNode && node.getRootNode() && node.getRootNode().host;
      node = node.parentElement || (host && host !== node ? host : null);
    }
    return 1;
  };
  const contentRank = (element) => {
    const tag = element.tagName;
    const role = element.getAttribute("role") || "";
    if (/^H[1-6]$/.test(tag) || role === "heading") return 0;
    if (tag === "P" || tag === "BLOCKQUOTE" || tag === "FIGCAPTION" || role === "paragraph") return 1;
    if (tag === "LI" || tag === "TD" || tag === "TH" || tag === "DD") return 2;
    if (interactive(element)) return 4;
    return 3;
  };
  const visit = (element, depth) => {
    if (!element || element.nodeType !== 1 || skipTag(element) || hidden(element)) return;
    const kids = [];
    if (element.shadowRoot) {
      for (const child of element.shadowRoot.children) kids.push(child);
    }
    for (const child of element.children || []) kids.push(child);
    const role = element.getAttribute("role") || "";
    const label = (element.getAttribute("aria-label") || element.getAttribute("alt") || "").trim();
    const wrapperTag = element.tagName === "DIV" || element.tagName === "SPAN" || element.tagName === "SECTION" || element.tagName === "MAIN" || element.tagName === "ARTICLE" || element.tagName === "NAV" || element.tagName === "HEADER" || element.tagName === "FOOTER" || element.tagName === "ASIDE";
    const isInteractive = interactive(element);
    const textTag = element.tagName === "P" || /^H[1-6]$/.test(element.tagName) || element.tagName === "LI" || element.tagName === "BLOCKQUOTE" || element.tagName === "FIGCAPTION" || element.tagName === "TD" || element.tagName === "TH" || role === "heading" || role === "paragraph";
    const wrapper = wrapperTag && !label && !role && !isInteractive && !textTag;
    if (!wrapper) {
      const rect = element.getBoundingClientRect();
      const raw = textTag || !element.childElementCount
        ? String(element.innerText || element.textContent || "")
        : "";
      found.push({
        element,
        depth,
        order: order++,
        rect,
        role: role || element.tagName.toLowerCase(),
        name: (isSecure(element) ? label : (label || raw)).trim().replace(/\s+/g, " ").slice(0, 160),
        interactive: isInteractive,
        // The sort compares each row many times. Its ancestors are fixed for this synchronous walk.
        section: zone(element),
        contentRank: contentRank(element),
      });
    }
    for (const child of kids) visit(child, wrapper ? depth : depth + 1);
  };
  const describe = (item, index) => ({
    index,
    role: item.role,
    name: item.name,
    tag: item.element.tagName,
    inputType: String(item.element.type || "").toLowerCase(),
    secure: isSecure(item.element),
    picker: item.element.tagName === "SELECT" || (item.element.tagName === "INPUT" && ["date", "time", "datetime-local", "month", "week", "color", "file"].includes(String(item.element.type || "").toLowerCase())),
    depth: item.depth,
    bounds: {
      x: Math.round(item.rect.x),
      y: Math.round(item.rect.y),
      width: Math.round(item.rect.width),
      height: Math.round(item.rect.height),
    },
  });
  // A number belongs to the element the last snapshot of this document gave it to, whatever came, went or was scrolled since. (MOSS's browser
  // and the extension run this in a world of their own, which the page can't see; the Playwright one in the page's.)
  if (onlyIndex !== undefined) {
    const item = Number.isInteger(onlyIndex) ? globalThis.openskyNumbered?.[onlyIndex] : undefined;
    if (!item || item.element.isConnected === false) return [];
    return [describe({ ...item, rect: placeOf(item.element) }, onlyIndex)];
  }
  if (root) visit(root, 0);
  const viewW = typeof window !== "undefined" && window.innerWidth ? window.innerWidth : 1200;
  const viewH = typeof window !== "undefined" && window.innerHeight ? window.innerHeight : 800;
  const visible = (rect) => rect && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < viewH && rect.left < viewW;
  found.sort((a, b) => {
    const shown = (visible(a.rect) ? 0 : 1) - (visible(b.rect) ? 0 : 1);
    if (shown) return shown;
    const heading = (a.role === "h1" ? 0 : 1) - (b.role === "h1" ? 0 : 1);
    if (heading) return heading;
    const zones = a.section - b.section;
    if (zones) return zones;
    const ranks = (a.contentRank ?? 3) - (b.contentRank ?? 3);
    if (ranks) return ranks;
    return a.order - b.order;
  });
  const kept = found.slice(0, 2000);
  const missingHeading = found.find((item) => item.role === "h1" && !kept.includes(item));
  if (missingHeading) {
    kept.pop();
    kept.unshift(missingHeading);
  }
  globalThis.openskyNumbered = kept;
  return kept.map(describe);
}

export function paragraphMentions(nodes, subject) {
  const needle = String(subject ?? "").trim().toLowerCase();
  if (!needle) return false;
  return (nodes ?? []).some((node) => {
    const role = String(node.role ?? "").toLowerCase();
    if (role !== "p" && role !== "paragraph") return false;
    return String(node.name ?? "").toLowerCase().includes(needle);
  });
}

export function selectorPoint(selector) {
  const isOverlay = (element) => element && element.tagName === "WINTER-AGENT-OVERLAY";
  const childElements = (node) => {
    const list = [];
    const push = (child) => {
      if (child && child.nodeType === 1 && !isOverlay(child)) list.push(child);
    };
    if (node && node.shadowRoot) {
      for (const child of node.shadowRoot.children || []) push(child);
    }
    if (!node || node.nodeType === 9) {
      push(document.body || document.documentElement);
      return list;
    }
    for (const child of node.children || []) push(child);
    return list;
  };
  const descendants = (node) => {
    const list = [];
    const stack = childElements(node);
    let index = 0;
    while (index < stack.length) {
      const current = stack[index++];
      list.push(current);
      for (const child of childElements(current)) stack.push(child);
    }
    return list;
  };
  const siblings = (node, adjacent) => {
    const root = node.getRootNode && node.getRootNode();
    const parent = node.parentElement || (root && root.host) || null;
    if (!parent) return [];
    const kids = childElements(parent);
    const at = kids.indexOf(node);
    if (at < 0) return [];
    return adjacent ? kids.slice(at + 1, at + 2) : kids.slice(at + 1);
  };
  const splitList = (value) => {
    const parts = [];
    let buf = "";
    let quote = "";
    let bracket = 0;
    for (const char of String(value)) {
      if (quote) {
        buf += char;
        if (char === quote) quote = "";
        continue;
      }
      if (char === "\"" || char === "'") {
        quote = char;
        buf += char;
        continue;
      }
      if (char === "[") bracket += 1;
      if (char === "]") bracket = Math.max(0, bracket - 1);
      if (char === "," && bracket === 0) {
        if (buf.trim()) parts.push(buf.trim());
        buf = "";
        continue;
      }
      buf += char;
    }
    if (buf.trim()) parts.push(buf.trim());
    return parts;
  };
  const tokenize = (value) => {
    const steps = [];
    let buf = "";
    let comb = " ";
    let quote = "";
    let bracket = 0;
    const push = () => {
      const sel = buf.trim();
      if (sel) steps.push({ comb, sel });
      buf = "";
    };
    for (const char of value) {
      if (quote) {
        buf += char;
        if (char === quote) quote = "";
        continue;
      }
      if (char === "\"" || char === "'") {
        quote = char;
        buf += char;
        continue;
      }
      if (char === "[") {
        bracket += 1;
        buf += char;
        continue;
      }
      if (char === "]") {
        bracket = Math.max(0, bracket - 1);
        buf += char;
        continue;
      }
      if (bracket === 0 && (char === ">" || char === "+" || char === "~")) {
        push();
        comb = char;
        continue;
      }
      if (bracket === 0 && /\s/.test(char)) {
        if (buf.trim()) {
          push();
          comb = " ";
        }
        continue;
      }
      buf += char;
    }
    push();
    return steps;
  };
  const matches = (element, sel) => {
    try {
      return Boolean(element.matches && element.matches(sel));
    } catch {
      return false;
    }
  };
  const find = (scope, steps, index) => {
    if (index >= steps.length) return null;
    const step = steps[index];
    let candidates;
    if (step.comb === ">") candidates = childElements(scope);
    else if (step.comb === "+") candidates = siblings(scope, true);
    else if (step.comb === "~") candidates = siblings(scope, false);
    else candidates = descendants(scope);
    for (const candidate of candidates) {
      if (!matches(candidate, step.sel)) continue;
      if (index === steps.length - 1) return candidate;
      const next = find(candidate, steps, index + 1);
      if (next) return next;
    }
    return null;
  };
  const pierce = (value) => {
    for (const alternative of splitList(value)) {
      const found = find(document, tokenize(alternative), 0);
      if (found) return found;
    }
    return null;
  };
  let element = null;
  try {
    const light = document.querySelector(selector);
    if (light && !isOverlay(light)) element = light;
  } catch {
    element = null;
  }
  if (!element) element = pierce(selector);
  if (!element || isOverlay(element)) return null;
  // An act goes to a place in the window, so an element that is scrolled away is brought there first.
  const placeOf = (element) => {
    const rect = element.getBoundingClientRect();
    const across = typeof window !== "undefined" && window.innerWidth ? window.innerWidth : 1200;
    const down = typeof window !== "undefined" && window.innerHeight ? window.innerHeight : 800;
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    if ((x >= 0 && y >= 0 && x < across && y < down) || !element.scrollIntoView) return rect;
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return element.getBoundingClientRect();
  };
  const rect = placeOf(element);
  // What is hidden has no place: its middle would be the corner of the page.
  if (!(rect.width > 0 && rect.height > 0)) return { hidden: true };
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

export function serializeDocument() {
  const isSecure = (element) => {
    const tag = element.tagName;
    if (tag === "INPUT" && String(element.type || "").toLowerCase() === "password") return true;
    const tokens = String(element.getAttribute && element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (tokens.some((t) => t === "current-password" || t === "new-password" || t === "one-time-code" || t.startsWith("cc-"))) return true;
    const host = String((element.ownerDocument && element.ownerDocument.location && element.ownerDocument.location.hostname) || (typeof location !== "undefined" ? location.hostname : "")).toLowerCase();
    const paymentHosts = ["stripe.com", "stripe.network", "braintreegateway.com", "braintree-api.com", "adyen.com", "adyenpayments.com", "checkout.com", "paypal.com", "paypalobjects.com", "squareup.com", "squarecdn.com", "recurly.com", "chargebee.com", "klarna.com", "spreedly.com", "authorize.net", "worldpay.com", "globalpay.com", "pay.google.com", "payments.amazon.com", "afterpay.com", "affirm.com"];
    if (!paymentHosts.some((h) => host === h || host.endsWith("." + h))) return false;
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") return ["", "text", "search", "email", "url", "tel", "number", "password", "date", "datetime-local", "month", "week", "time"].includes(String(element.type || "").toLowerCase());
    return Boolean(element.isContentEditable);
  };
  const serialize = (node) => {
    if (!node) return "";
    if (node.nodeType === 3) return node.textContent ?? "";
    if (node.nodeType !== 1) return "";
    if (node.tagName === "WINTER-AGENT-OVERLAY") return "";
    const secure = isSecure(node);
    const attrs = [...node.attributes]
      .filter((attr) => !(secure && attr.name.toLowerCase() === "value"))
      .map((attr) => ` ${attr.name}="${String(attr.value).replaceAll('"', "&quot;")}"`).join("");
    const children = secure && node.tagName === "TEXTAREA" ? "" : [...node.childNodes].map(serialize).join("");
    const shadow = node.shadowRoot
      ? `<template shadowrootmode="open">${[...node.shadowRoot.childNodes].map(serialize).join("")}</template>`
      : "";
    const tag = node.tagName.toLowerCase();
    return `<${tag}${attrs}>${shadow}${children}</${tag}>`;
  };
  // outerHTML omits open shadow roots; the template above keeps them in the returned markup.
  return document.documentElement ? serialize(document.documentElement) : "";
}
