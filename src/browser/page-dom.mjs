/** Page-world helpers. Playwright serializes these functions, so each one is self-contained.
 *
 *  The secure-field rule is written into each helper that needs it (a serialized helper cannot share a
 *  closure): a password input, an `autocomplete` password / one-time-code / card field, or any text entry
 *  in a payment provider's frame. Its value is never returned, and typing into one is refused by the tab
 *  code that asks `focusedSecureField` first. */

export function fieldFactsBySelector(selector) {
  const isSecure = (element) => {
    const mask = typeof getComputedStyle === "function" ? getComputedStyle(element).webkitTextSecurity : "";
    if ((mask && mask !== "none") || /-webkit-text-security\s*:\s*(disc|circle|square)/i.test(element.getAttribute?.("style") || "")) return true;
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
  const label = element.closest ? element.closest("label") : null;
  return {
    secure: isSecure(element),
    select: tag === "SELECT",
    file: (tag === "INPUT" && type === "file") || Boolean(label && label.control && label.control.type === "file"),
    picker: tag === "SELECT" || (tag === "INPUT" && (["date", "time", "datetime-local", "month", "week", "color"].includes(type) || type === "file")),
    editable: Boolean(element.isContentEditable) && tag !== "SELECT",
  };
}

export function setFieldBySelector(selector, value, mode) {
  // Playwright passes one argument to evaluate. The two browser attaches call this directly.
  if (arguments.length === 1 && Array.isArray(selector)) [selector, value, mode] = selector;
  const isSecure = (element) => {
    const mask = typeof getComputedStyle === "function" ? getComputedStyle(element).webkitTextSecurity : "";
    if ((mask && mask !== "none") || /-webkit-text-security\s*:\s*(disc|circle|square)/i.test(element.getAttribute?.("style") || "")) return true;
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
    const mask = typeof getComputedStyle === "function" ? getComputedStyle(element).webkitTextSecurity : "";
    if ((mask && mask !== "none") || /-webkit-text-security\s*:\s*(disc|circle|square)/i.test(element.getAttribute?.("style") || "")) return true;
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
    const mask = typeof getComputedStyle === "function" ? getComputedStyle(element).webkitTextSecurity : "";
    if ((mask && mask !== "none") || /-webkit-text-security\s*:\s*(disc|circle|square)/i.test(element.getAttribute?.("style") || "")) return true;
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

export function collectNodes(onlyIndex, from) {
  if (arguments.length === 1 && Array.isArray(onlyIndex)) [onlyIndex, from] = onlyIndex;
  const paymentDocuments = new Map(), invisible = new Set();
  const paymentHosts = ["stripe.com", "stripe.network", "braintreegateway.com", "braintree-api.com", "adyen.com", "adyenpayments.com", "checkout.com", "paypal.com", "paypalobjects.com", "squareup.com", "squarecdn.com", "recurly.com", "chargebee.com", "klarna.com", "spreedly.com", "authorize.net", "worldpay.com", "globalpay.com", "pay.google.com", "payments.amazon.com", "afterpay.com", "affirm.com"];
  const isSecure = (element) => {
    const doc = element.ownerDocument ?? document;
    if (!paymentDocuments.has(doc)) {
      const host = String(doc.location?.hostname ?? (typeof location === "undefined" ? "" : location.hostname)).toLowerCase();
      paymentDocuments.set(doc, paymentHosts.some(h => host === h || host.endsWith("." + h)));
    }
    if (paymentDocuments.get(doc)) return true;
    const style = typeof getComputedStyle === "function" ? getComputedStyle(element) : null;
    if (style && (style.display === "none" || style.visibility === "hidden")) invisible.add(element);
    if (style?.webkitTextSecurity && style.webkitTextSecurity !== "none") return true;
    const tag = element.tagName;
    if (tag === "INPUT" && (element.type || element.getAttribute("type") || "").toLowerCase() === "password") return true;
    if (element.hasAttributes?.() !== false) {
      if (/-webkit-text-security\s*:\s*(disc|circle|square)/i.test(element.getAttribute("style") || "")) return true;
      if (/(?:^|\s)(?:current-password|new-password|one-time-code|cc-\S*)(?:\s|$)/i.test(element.getAttribute("autocomplete") || "")) return true;
    }
    if (tag === "IFRAME" || tag === "FRAME") {
      try {
        const site = new URL(element.src, element.ownerDocument?.baseURI).hostname;
        return paymentHosts.some(h => site === h || site.endsWith("." + h));
      } catch { return false; }
    }
    return false;
  };
  // Where a click lands on this element: its middle, or the middle of one of its lines. What is scrolled away, in the window or in a part of the page, is
  // brought into view first. An element without such a place is hidden, out of reach (`away`), or has something else over it (`covered`).
  const reach = (element) => {
    const across = typeof window !== "undefined" && window.innerWidth ? window.innerWidth : 1200;
    const down = typeof window !== "undefined" && window.innerHeight ? window.innerHeight : 800;
    const topAt = (root, x, y) => (root.elementsFromPoint ? [...root.elementsFromPoint(x, y)] : [root.elementFromPoint(x, y)]).find((one) => one && one.tagName !== "WINTER-AGENT-OVERLAY") || null;
    let cover = null;
    const lands = ({ x, y }) => {
      if (!document.elementFromPoint) return true;
      let top = topAt(document, x, y);
      for (let depth = 0; top && top.shadowRoot && top.shadowRoot.elementFromPoint && depth < 50; depth += 1) {
        const inner = topAt(top.shadowRoot, x, y);
        if (!inner || inner === top) break;
        top = inner;
      }
      cover = top;
      for (let one = top; one; one = one.assignedSlot || one.parentElement || (one.getRootNode && one.getRootNode().host)) {
        // (A click on a field's own label is one on the field.)
        if (one === element || (one.tagName === "LABEL" && one.control === element)) return true;
      }
      return false;
    };
    if (typeof getComputedStyle === "function" && getComputedStyle(element).visibility === "hidden") return { hidden: true };
    for (const brought of [false, true]) {
      if (brought) {
        if (!element.scrollIntoView) break;
        element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      }
      cover = null;
      const rect = element.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return { hidden: true };
      const lines = element.getClientRects ? [...element.getClientRects()].slice(0, 8) : [];
      for (const box of [rect, ...lines]) {
        const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        if (box.width > 0 && box.height > 0 && at.x >= 0 && at.y >= 0 && at.x < across && at.y < down && lands(at)) return at;
      }
    }
    if (!cover) return { away: true };
    const said = protectedNodes.has(cover) || !ranges.has(cover) ? "" : tidy(wordsOf(cover)).slice(0, 60);
    return { covered: `${cover.tagName.toLowerCase()}${said ? ` ${JSON.stringify(said)}` : ""}` };
  };
  const root = document.body || document.documentElement;
  const found = [];
  let order = 0;
  const skipTag = (element) => {
    const tag = element.tagName;
    return tag === "SCRIPT" || tag === "STYLE" || tag === "SVG" || tag === "NOSCRIPT" || tag === "TEMPLATE" || tag === "WINTER-AGENT-OVERLAY";
  };
  const hidden = element => invisible.has(element) || element.hidden || element.getAttribute("aria-hidden") === "true";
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
      node = above(node);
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
  // Page-local numbers and object identities. Nothing in an index record owns a DOM node.
  const list = globalThis.openskyNumbered ??= { next: 0, items: new Map(), numbers: new WeakMap(), keys: new WeakMap(), serial: 0 };
  list.next = Math.max(list.next, Number.isInteger(from) ? from : 0);
  const key = (node) => {
    if (!list.keys.has(node)) list.keys.set(node, ++list.serial);
    return list.keys.get(node);
  };
  const above = (node) => node.parentElement || node.getRootNode?.().host || null;
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;

  // A token's full spelling is compared. Only names for display are shortened. Fields contribute
  // a mark of the whole value, never the value itself. The index of a field survives only on that node.
  const mark = (value) => {
    let a = 7, b = 3;
    for (let i = 0; i < value.length; i++) {
      a = Math.imul(a ^ value.charCodeAt(i), 16777619);
      b = Math.imul(b + value.charCodeAt(i), 1540483477) ^ (b >>> 13);
    }
    return [value.length, a, b].join();
  };
  const COUNT = /^[\s×#＃(（[［]*(\p{Nd}{1,2}\+?|\p{Nd}{1,3}\s*[%％٪件個通人名回枚点本])[\s.．、)）\]］]*$/u;
  const VALUE = /^[\s\p{Sc}+−-]*\p{Nd}+([.,:٫٬．，：]\p{Nd}+)+[\s%％٪\p{Sc}]*$/u;
  const TAIL = /\s*([(（]\s*\p{Nd}{1,3}\+?\s*[件個通人名回枚点本]?\s*[)）]|[×✕]\s*\p{Nd}{1,3})$/u;
  const tidy = (text) => text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().replace(/\s+/g, " ");
  const ofType = (node, types) => node.tagName === "INPUT" && types.test(String(node.type || node.getAttribute("type") || "text"));
  const presses = (node) => node.tagName === "BUTTON" || ofType(node, /^(submit|button|reset|image)$/i) || /^(button|switch)$/.test(node.getAttribute?.("role") || "");
  const tokens = [], ranges = new Map(), protectedNodes = new Set(), privateBelow = new Set();
  const put = (kind, text, more) => tokens.push({ kind, text, ...more });
  const say = (raw, button, counter, inline) => {
    const text = tidy(raw);
    if (!text) return;
    const number = /\p{Nd}/u.test(text) && (!/\p{L}/u.test(text) || COUNT.test(text));
    const base = !number && /[\p{L}\p{N}]/u.test(text) ? text.replace(TAIL, "") || text : null;
    const passes = number && (counter || /[%％٪]/.test(text));
    const variable = passes || VALUE.test(text) || (inline && COUNT.test(text)) || base && base !== text || /^\p{Nd}+ likes?$/u.test(text);
    const fixed = base && base !== text ? base : "";
    const amount = variable ? fixed + text.slice(fixed.length).replace(/\p{Nd}+/gu, "#") : null;
    put(button ? "button" : "text", text, { base, number, passes, amount });
  };
  // Walk once, keeping the range for each subtree. Never flatten an ancestor's innerText
  // over a private region, even for an error message or an accessibility name.
  const editorText = node => {
    if (!node.childElementCount) return node.textContent || "";
    let value = "";
    for (const child of node.childNodes) {
      if (child.nodeType === 3) value += child.textContent;
      else if (child.nodeType === 1 && !skipTag(child) && !isSecure(child)) value += editorText(child);
    }
    return value;
  };
  const identityAttributes = ["role", "aria-pressed", "aria-checked", "aria-selected", "aria-expanded", "href", "src", "formaction", "action", "id", "data-id", "data-key", "name", "for"];
  const walk = (element, button = false, counter = false) => {
    if (skipTag(element) || /^svg$/i.test(element.tagName)) return;
    const start = tokens.length;
    let header;
    const attr = name => element.getAttribute(name);
    if (isSecure(element)) {
      protectedNodes.add(element);
      privateBelow.add(element);
      put("private", String(key(element)));
    } else {
      if (hidden(element)) put("hidden", String(key(element)));
      button ||= presses(element);
      if (element.hasAttributes?.() !== false) {
        const label = attr("aria-label");
        if (label) put("label", tidy(label));
        for (const name of identityAttributes) {
          const value = attr(name);
          if (value != null) put(name, name === "href" ? String(element.href || value) : value);
        }
        const picture = /url\([^)]*\)/.exec(attr("style") || "");
        if (picture) put("picture", picture[0]);
        if (attr("alt")) say(attr("alt"), button);
      }
      if (element.tagName === "LABEL" && element.control) {
        put("control", String(key(element.control)));
      }
      if (element.tagName === "INPUT") {
        put("type", element.type || "text");
        if (ofType(element, /^(checkbox|radio)$/i)) put("checked", String(element.checked));
      }
      if (ofType(element, /^(submit|button|reset)$/i)) say(String(element.value || ""), true);
      else if (/^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName) || element.isContentEditable) {
        privateBelow.add(element);
        if (!ofType(element, /^(file|image)$/i)) {
          const value = element.isContentEditable ? editorText(element) : element.value;
          put("field", mark(String(value ?? "")), { field: key(element) });
        }
      } else {
        header = tokens.length;
        const kids = [];
        const add = nodes => {
          for (let i = 0; i < nodes.length; i++) {
            const kid = nodes[i];
            if (kid.nodeType === 1 || (kid.nodeType === 3 && kid.textContent.trim())) kids.push(kid);
          }
        };
        if (element.shadowRoot) add(element.shadowRoot.childNodes);
        add(element.childNodes || element.children);
        for (let i = 0; i < kids.length; i++) {
          const kid = kids[i];
          const between = counter || (i > 0 && i + 1 < kids.length && presses(kids[i - 1]) && presses(kids[i + 1]));
          if (kid.nodeType === 3) say(kid.textContent, button, between, /^(B|STRONG|EM|I|MARK|CODE|BDI)$/.test(element.tagName));
          else {
            walk(kid, button, between);
            if (privateBelow.has(kid)) privateBelow.add(element);
          }
        }
        if (!kids.length && !element.childElementCount) say(element.innerText || element.textContent || "", button, counter, false);
      }
    }
    ranges.set(element, [start, tokens.length, header ?? tokens.length]);
  };
  if (root) walk(root);

  const wordsOf = (element) => {
    const range = ranges.get(element);
    if (!range) return "";
    if (!privateBelow.has(element)) return element.innerText || element.textContent || "";
    return tokens.slice(...range).filter(t => t.kind === "text" || t.kind === "button").map(t => t.text).join(" ");
  };
  const factsOf = (element) => {
    const role = element.getAttribute("role") || "";
    const label = !ranges.has(element) || protectedNodes.has(element) ? "" : (element.getAttribute("aria-label") || element.getAttribute("alt") || "").trim();
    const textTag = /^(P|H[1-6]|LI|BLOCKQUOTE|FIGCAPTION|TD|TH)$/.test(element.tagName) || role === "heading" || role === "paragraph";
    const raw = textTag || !element.childElementCount ? wordsOf(element) : "";
    const name = tidy(label || raw).slice(0, 160);
    return { role: role || element.tagName.toLowerCase(), name, label, textTag };
  };

  const listed = node => /^(TR|LI)$/.test(node.tagName) || /^(row|listitem|option|treeitem)$/.test(node.getAttribute("role") || "");
  const kin = new Map();
  const shapes = new Map();
  const made = node => {
    if (!shapes.has(node)) shapes.set(node, [
      node.tagName + "." + (node.getAttribute("class") || "").trim().split(/\s+/)[0],
      node.tagName + " " + [...node.children].map(c => c.tagName),
    ]);
    return shapes.get(node);
  };
  const alike = (node) => {
    const parent = node.parentElement;
    if (!parent || /^T[DH]$/.test(node.tagName)) return false;
    if (!kin.has(parent)) {
      const counts = new Map();
      for (const child of parent.children) for (const way of made(child)) counts.set(way, (counts.get(way) || 0) + 1);
      kin.set(parent, counts);
    }
    return made(node).some(way => !way.endsWith(".") && kin.get(parent).get(way) > 1);
  };
  // Each enclosing row counts, including a card around a list. A list's other rows
  // are not ancestors of this control. A lone card has no siblings to identify it by.
  const lists = new Map();
  const onlyRows = node => {
    if (!lists.has(node)) {
      const children = [...node.children];
      const same = children.length > 1 && !interactive(children[0]) &&
        (children.every(listed) || made(children[0]).some(way => !way.endsWith(".") && children.every(kid => made(kid).includes(way))));
      const plain = [...(node.childNodes || [])].some(kid => kid.nodeType === 3 && kid.textContent.trim());
      lists.set(node, !plain && (same || children.every(listed)));
    }
    return lists.get(node);
  };
  const rowsOf = control => {
    const rows = [];
    let child = control;
    for (let node = above(control); node && node !== root; child = node, node = above(node)) {
      const [a, b] = ranges.get(node) || [0, 0], [c, d] = ranges.get(child) || [0, 0];
      if (listed(node) || (!onlyRows(node) && (a < c || d < b || alike(node)))) rows.push(node);
    }
    return rows;
  };
  // A changing amount needs an unambiguous name. Two rows called "Version" with
  // different numbers must never trade places as the same item.
  const names = new Map();
  const unique = (part, base) => {
    if (!base) return false;
    let parent = above(part);
    while (parent && parent !== root && parent.children.length === 1) parent = above(parent);
    if (!parent) return true;
    if (!names.has(parent)) {
      const counts = new Map();
      for (const child of [...(parent.shadowRoot?.children || []), ...parent.children]) {
        const words = new Set(tokens.slice(...(ranges.get(child) || [0, 0])).map(t => t.base).filter(Boolean));
        for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
      }
      names.set(parent, counts);
    }
    return names.get(parent).get(base) === 1;
  };
  const parts = new Map();
  const partOf = (node) => {
    if (parts.has(node)) return parts.get(node);
    const all = tokens.slice(...(ranges.get(node) || [0, 0]));
    const first = all.findIndex(t => t.kind === "text" && t.base);
    const named = first >= 0 && all.some(t => t.amount) && unique(node, all[first].base);
    const part = { key: key(node), all, first, named };
    parts.set(node, part);
    return part;
  };
  // A list is not itself a row. Its identity and label still count, even if a
  // page moves a whole row unchanged into a different list.
  const headers = new Map();
  const identify = (node, rows) => {
    const id = [node, ...rows].map(partOf);
    for (let parent = above(node); parent && parent !== root; parent = above(parent)) {
      if (rows.includes(parent)) continue;
      if (!headers.has(parent)) {
        const [start, , end] = ranges.get(parent) ?? [0, 0, 0];
        headers.set(parent, { key: key(parent), all: tokens.slice(start, end) });
      }
      id.push(headers.get(parent));
    }
    return id;
  };
  // Compare every part in order. Only an amount under the same unique name, or
  // the same field still focused at the press, can have different contents.
  const difference = (before, after, focus) => {
    for (let i = 0; i < before.length; i++) {
      const a = before[i], b = after[i];
      if (!b || a.key !== b.key || a.all.length !== b.all.length) return i;
      for (let j = 0; j < a.all.length; j++) {
        const x = a.all[j], y = b.all[j];
        if (x.kind !== y.kind || x.field !== y.field) return i;
        if (x.text === y.text || (x.field && x.field === focus)) continue;
        if (a.named && b.named && x.amount && x.amount === y.amount && (x.passes || j >= a.first)) continue;
        return i;
      }
    }
    return before.length === after.length ? -1 : before.length;
  };
  const visit = (element, depth) => {
    if (!element || element.nodeType !== 1 || skipTag(element) || hidden(element)) return;
    const { role, name, label, textTag } = factsOf(element);
    const wrapperTag = element.tagName === "DIV" || element.tagName === "SPAN" || element.tagName === "SECTION" || element.tagName === "MAIN" || element.tagName === "ARTICLE" || element.tagName === "NAV" || element.tagName === "HEADER" || element.tagName === "FOOTER" || element.tagName === "ASIDE";
    const isInteractive = interactive(element);
    const wrapper = wrapperTag && !label && !element.getAttribute("role") && !isInteractive && !textTag;
    if (!wrapper) {
      const rect = element.getBoundingClientRect();
      found.push({
        element,
        depth,
        order: order++,
        rect,
        role,
        name,
        interactive: isInteractive,
        // The sort compares each row many times. Its ancestors are fixed for this synchronous walk.
        section: zone(element),
        contentRank: contentRank(element),
      });
    }
    if (protectedNodes.has(element) || element.isContentEditable) return;
    const next = wrapper ? depth : depth + 1;
    if (element.shadowRoot) for (const child of element.shadowRoot.children) visit(child, next);
    for (const child of element.children) visit(child, next);
  };
  const describe = (item, index) => {
    const { element } = item;
    // A label stands for its field; a click on it, or on what is in it, opens a file field's chooser.
    const field = element.tagName === "LABEL" ? element.control : element;
    const label = element.closest ? element.closest("label") : null;
    const type = label && label.control && label.control.type === "file" ? "file" : String(element.type || "").toLowerCase();
    return {
      index,
      role: item.role,
      name: item.name,
      tag: element.tagName,
      inputType: type,
      secure: protectedNodes.has(element) || Boolean(field && field !== element && isSecure(field)),
      picker: element.tagName === "SELECT" || (element.tagName === "INPUT" && ["date", "time", "datetime-local", "month", "week", "color", "file"].includes(type)),
      takesText: Boolean(field) && !field.disabled && !field.readOnly && (field.tagName === "TEXTAREA" || Boolean(field.isContentEditable)
        || (field.tagName === "INPUT" && ["", "text", "search", "email", "url", "tel", "number", "password"].includes(String(field.type || "").toLowerCase()))),
      depth: item.depth,
      bounds: {
        x: Math.round(item.rect.x),
        y: Math.round(item.rect.y),
        width: Math.round(item.rect.width),
        height: Math.round(item.rect.height),
      },
    };
  };
  // Numbering a refreshed part uses exactly the snapshot rule, without a focus exemption.
  const register = item => {
    const { element, role, name, depth } = item;
    const rows = rowsOf(element);
    const id = identify(element, rows);
    const had = list.numbers.get(element);
    const same = had && list.items.get(had.index) === had && had.role === role && difference(had.id, id, null) === -1;
    if (had && !same) list.items.delete(had.index);
    const index = same ? had.index : list.next++;
    const record = { index, ref: new WeakRef(element), role, name, id, depth };
    const scope = rows[0] || above(element);
    if (scope && scope !== root) {
      record.scope = new WeakRef(scope);
      const parent = above(scope);
      if (parent && parent !== root) record.parent = new WeakRef(parent);
    }
    list.numbers.set(element, record);
    list.items.set(index, record);
    return describe(item, index);
  };
  const caption = (item, part, own) => {
    const self = new Set(own ? [] : item.id?.[0].all);
    const words = (part?.all || []).filter(t => !self.has(t) && (t.kind === "text" || t.kind === "button"));
    const text = words.filter(t => t.kind === "text" && !t.passes);
    const details = text.length ? text : words;
    const name = details.map(t => t.text).join(" ").slice(0, 120);
    const label = item.name || (own ? name : "");
    return item.role + " " + JSON.stringify(label) + (!own && name ? " in " + JSON.stringify(name) : "");
  };
  // Give the caller a small live list in the refusal itself. Only a later, explicit
  // action can use it. The original number can never be brought back by an undo.
  const refresh = (item, element, scope, was, changed, reason) => {
    list.items.delete(item.index);
    if (element && list.numbers.get(element) === item) list.numbers.delete(element);
    if (scope && scope.isConnected !== false && ranges.has(scope)) {
      visit(scope, 0);
      // A mail list may have put the requested message into the neighbouring slot.
      if (listed(scope) || alike(scope)) {
        for (const neighbour of [scope.previousElementSibling, scope.nextElementSibling]) {
          if (neighbour && ranges.has(neighbour)) visit(neighbour, 0);
        }
      }
    }
    const choices = found.filter(row => row.interactive || row.element === element);
    const target = choices.findIndex(row => row.element === element);
    const offset = Math.max(0, target - 6);
    const near = choices.slice(offset, offset + 16);
    const current = near.map(row => {
      const node = register(row);
      const record = list.items.get(node.index);
      return "[" + node.index + "] " + caption(record, record.id[1] || record.id[0], record.id.length === 1);
    });
    if (!element && !current.length) return [];
    return [{ index: item.index, was, changed, reason, current, next: list.next }];
  };
  if (onlyIndex != null) {
    const item = Number.isInteger(onlyIndex) ? list.items.get(onlyIndex) : undefined;
    if (!item) return [];
    const element = item.ref.deref();
    if (!element || element.isConnected === false) {
      const scope = item.scope?.deref();
      const parent = item.parent?.deref();
      return refresh(item, null, scope && ranges.has(scope) ? scope : parent, caption(item, item.id[1], false), "gone");
    }
    if (hidden(element)) return [{ index: onlyIndex, at: { hidden: true } }];
    const now = factsOf(element), rows = rowsOf(element);
    const id = identify(element, rows);
    const change = difference(item.id, id, focused && key(focused));
    if (change >= 0 || item.role !== now.role || !ranges.has(element)) {
      const i = Math.max(0, change);
      const was = caption(item, item.id[i], i === 0);
      const is = caption({ ...now, id }, id[i], i === 0);
      const old = item.id[i], fresh = id[i];
      const changed = old?.all.find((t, j) => t.kind !== fresh?.all[j]?.kind || t.text !== fresh.all[j].text);
      const reason = !old || !fresh || old.key !== fresh.key ? "the row changed"
        : changed?.kind === "field" ? "a field changed"
        : changed?.kind === "href" ? "a link changed" : "the contents changed";
      return refresh(item, element, rows[i - 1] || rows[0] || element, was,
        was === is ? is + " with something else beside it" : is, was === is ? reason : undefined);
    }
    const at = reach(element);
    return [{ ...describe({ element, role: now.role, name: now.name, depth: item.depth, rect: element.getBoundingClientRect() }, onlyIndex), at }];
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
  for (const [index, item] of list.items) {
    const element = item.ref.deref();
    if (!element || element.isConnected === false) list.items.delete(index);
  }
  return kept.map(register);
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
  // Where a click lands on this element: its middle, or the middle of one of its lines. What is scrolled away, in the window or in a part of the page, is
  // brought into view first. An element without such a place is hidden, out of reach (`away`), or has something else over it (`covered`).
  const reach = (element) => {
    const across = typeof window !== "undefined" && window.innerWidth ? window.innerWidth : 1200;
    const down = typeof window !== "undefined" && window.innerHeight ? window.innerHeight : 800;
    const topAt = (root, x, y) => (root.elementsFromPoint ? [...root.elementsFromPoint(x, y)] : [root.elementFromPoint(x, y)]).find((one) => one && one.tagName !== "WINTER-AGENT-OVERLAY") || null;
    let cover = null;
    const lands = ({ x, y }) => {
      if (!document.elementFromPoint) return true;
      let top = topAt(document, x, y);
      for (let depth = 0; top && top.shadowRoot && top.shadowRoot.elementFromPoint && depth < 50; depth += 1) {
        const inner = topAt(top.shadowRoot, x, y);
        if (!inner || inner === top) break;
        top = inner;
      }
      cover = top;
      for (let one = top; one; one = one.assignedSlot || one.parentElement || (one.getRootNode && one.getRootNode().host)) {
        // (A click on a field's own label is one on the field.)
        if (one === element || (one.tagName === "LABEL" && one.control === element)) return true;
      }
      return false;
    };
    if (typeof getComputedStyle === "function" && getComputedStyle(element).visibility === "hidden") return { hidden: true };
    for (const brought of [false, true]) {
      if (brought) {
        if (!element.scrollIntoView) break;
        element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      }
      cover = null;
      const rect = element.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return { hidden: true };
      const lines = element.getClientRects ? [...element.getClientRects()].slice(0, 8) : [];
      for (const box of [rect, ...lines]) {
        const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        if (box.width > 0 && box.height > 0 && at.x >= 0 && at.y >= 0 && at.x < across && at.y < down && lands(at)) return at;
      }
    }
    if (!cover) return { away: true };
    const isSecure = (element) => {
      const mask = typeof getComputedStyle === "function" ? getComputedStyle(element).webkitTextSecurity : "";
      if ((mask && mask !== "none") || /-webkit-text-security\s*:\s*(disc|circle|square)/i.test(element.getAttribute?.("style") || "")) return true;
      const tag = element.tagName;
      if (tag === "INPUT" && String(element.type || "").toLowerCase() === "password") return true;
      const tokens = String(element.getAttribute && element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
      if (tokens.some((t) => t === "current-password" || t === "new-password" || t === "one-time-code" || t.startsWith("cc-"))) return true;
      const host = String((element.ownerDocument && element.ownerDocument.location && element.ownerDocument.location.hostname) || (typeof location !== "undefined" ? location.hostname : "")).toLowerCase();
      const paymentHosts = ["stripe.com", "stripe.network", "braintreegateway.com", "braintree-api.com", "adyen.com", "adyenpayments.com", "checkout.com", "paypal.com", "paypalobjects.com", "squareup.com", "squarecdn.com", "recurly.com", "chargebee.com", "klarna.com", "spreedly.com", "authorize.net", "worldpay.com", "globalpay.com", "pay.google.com", "payments.amazon.com", "afterpay.com", "affirm.com"];
      if (paymentHosts.some(h => host === h || host.endsWith("." + h))) return true;
      if (tag === "IFRAME" || tag === "FRAME") {
        try {
          const site = new URL(element.src, element.ownerDocument?.baseURI).hostname;
          return paymentHosts.some(h => site === h || site.endsWith("." + h));
        } catch { return false; }
      }
      return false;
    };
    let privateCover = cover.childElementCount > 0;
    for (let node = cover; node && !privateCover; node = node.parentElement || node.getRootNode?.().host) privateCover = isSecure(node);
    const said = privateCover ? "" : String(cover.innerText || "").trim().replace(/\s+/g, " ").slice(0, 60);
    return { covered: `${cover.tagName.toLowerCase()}${said ? ` ${JSON.stringify(said)}` : ""}` };
  };
  return reach(element);
}

export function serializeDocument() {
  const isSecure = (element) => {
    const mask = typeof getComputedStyle === "function" ? getComputedStyle(element).webkitTextSecurity : "";
    if ((mask && mask !== "none") || /-webkit-text-security\s*:\s*(disc|circle|square)/i.test(element.getAttribute?.("style") || "")) return true;
    const tag = element.tagName;
    if (tag === "INPUT" && String(element.type || "").toLowerCase() === "password") return true;
    const tokens = String(element.getAttribute && element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (tokens.some((t) => t === "current-password" || t === "new-password" || t === "one-time-code" || t.startsWith("cc-"))) return true;
    const host = String((element.ownerDocument && element.ownerDocument.location && element.ownerDocument.location.hostname) || (typeof location !== "undefined" ? location.hostname : "")).toLowerCase();
    const paymentHosts = ["stripe.com", "stripe.network", "braintreegateway.com", "braintree-api.com", "adyen.com", "adyenpayments.com", "checkout.com", "paypal.com", "paypalobjects.com", "squareup.com", "squarecdn.com", "recurly.com", "chargebee.com", "klarna.com", "spreedly.com", "authorize.net", "worldpay.com", "globalpay.com", "pay.google.com", "payments.amazon.com", "afterpay.com", "affirm.com"];
    if (paymentHosts.some(h => host === h || host.endsWith("." + h))) return true;
    if (tag === "IFRAME" || tag === "FRAME") {
      try {
        const site = new URL(element.src, element.ownerDocument?.baseURI).hostname;
        return paymentHosts.some(h => site === h || site.endsWith("." + h));
      } catch { return false; }
    }
    return false;
  };
  const serialize = (node) => {
    if (!node) return "";
    if (node.nodeType === 3) return node.textContent ?? "";
    if (node.nodeType !== 1) return "";
    if (node.tagName === "WINTER-AGENT-OVERLAY") return "";
    if (isSecure(node)) return "";
    const attrs = [...node.attributes]
      .map((attr) => ` ${attr.name}="${String(attr.value).replaceAll('"', "&quot;")}"`).join("");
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
