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

export function collectNodes(onlyIndex, from) {
  if (arguments.length === 1 && Array.isArray(onlyIndex)) [onlyIndex, from] = onlyIndex;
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
    const said = String((cover.getAttribute && cover.getAttribute("aria-label")) || cover.innerText || "").trim().replace(/\s+/g, " ").slice(0, 60);
    return { covered: `${cover.tagName.toLowerCase()}${said ? ` ${JSON.stringify(said)}` : ""}` };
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
  // What a snapshot says an element is.
  const factsOf = (element) => {
    const role = element.getAttribute("role") || "";
    const label = (element.getAttribute("aria-label") || element.getAttribute("alt") || "").trim();
    const textTag = element.tagName === "P" || /^H[1-6]$/.test(element.tagName) || element.tagName === "LI" || element.tagName === "BLOCKQUOTE" || element.tagName === "FIGCAPTION" || element.tagName === "TD" || element.tagName === "TH" || role === "heading" || role === "paragraph";
    const raw = textTag || !element.childElementCount
      ? String(element.innerText || element.textContent || "")
      : "";
    const said = (words) => words.trim().replace(/\s+/g, " ").slice(0, 160);
    return {
      role: role || element.tagName.toLowerCase(),
      name: said(isSecure(element) ? label : (label || raw)),
      // What a person writes in it doesn't make it another element.
      known: said(isSecure(element) || element.isContentEditable || element.tagName === "TEXTAREA" ? label : (label || raw)),
      label,
      textTag,
    };
  };
  // What identifies a control: a page can use a row, its Delete with it, again for something else, and a press on the wrong thing is worse than a refusal.
  // The first text of a row (or of the control itself) names it if no other row of its list has that text; else everything it says does, and where there is no
  // text, everything there is: numbers, buttons' words and states, links, pictures and a mark of what stands in its fields (never that itself, and none of a
  // password or a payment). `identify` says it at the snapshot and at the press, `another` compares.
  const COUNT = /^[\s×#＃(（[［]*(\p{Nd}{1,2}\+?|\p{Nd}{1,3}\s*[%％٪件個通人名回枚点本])[\s.．、)）\]］]*$/u;
  // A price, a time: what a page keeps writing anew behind a name.
  const VALUE = /^[\s\p{Sc}+−-]*\p{Nd}+([.,:٫٬．，：]\p{Nd}+)+[\s%％٪\p{Sc}]*$/u;
  const TAIL = /\s*([(（]\s*\p{Nd}{1,3}\+?\s*[件個通人名回枚点本]?\s*[)）]|[×✕]\s*\p{Nd}{1,3})$/u;
  const PLAIN = /^(B|STRONG|EM|I|MARK|CODE|BDI)$/;
  const tidy = (text) => text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().replace(/\s+/g, " ");
  const above = (element) => element.parentElement || (element.getRootNode && element.getRootNode().host) || null;
  const ofType = (node, types) => node.tagName === "INPUT" && types.test(String(node.type || (node.getAttribute && node.getAttribute("type")) || "text"));
  const presses = (node) => node.tagName === "BUTTON" || ofType(node, /^(submit|button|reset|image)$/i) || /^(button|switch)$/.test((node.getAttribute && node.getAttribute("role")) || "");
  // All the page says, once, in order, and which part of that each element has.
  let page = null;
  const seen = () => {
    if (page) return page;
    const tokens = [], ranges = new Map();
    const mark = (text) => {
      const words = text.length > 2000 ? `${text.length} ${text.slice(0, 1000)}${text.slice(-1000)}` : text;
      let a = 7, b = 3;
      for (let at = 0; at < words.length; at += 1) { a = Math.imul(a ^ words.charCodeAt(at), 16777619); b = Math.imul(b + words.charCodeAt(at), 1540483477) ^ (b >>> 13); }
      return [a, b];
    };
    // `held`: the rows of a long list it stands in.
    let held = [];
    const put = (kind, text, more) => tokens.push({ kind, text, mark: mark(`${kind} ${text}`), held, ...more });
    // `base` is a text without the count or the value behind it (its `amount`). One without letters names nothing; `passes`: it says how far something is.
    const say = (raw, front, button, counter) => {
      const full = tidy(raw).slice(0, 300);
      if (!full) return;
      const kind = button ? "button" : "text", number = /\p{Nd}/u.test(full) && (!/\p{L}/u.test(full) || COUNT.test(full));
      if (number || !/[\p{L}\p{N}]/u.test(full)) return void put(kind, full, { number, passes: number && (counter || /[%％٪]/.test(full)) });
      const base = tidy(front ?? full).replace(TAIL, "") || full;
      put(kind, full, { base, ...(base === full ? {} : { amount: full.slice(base.length), rest: mark(`${kind} ${base}`) }) });
    };
    const joined = (node) => node.nodeType === 3 || (PLAIN.test(node.tagName) && !node.childElementCount && !interactive(node));
    const walk = (element, button, counter) => {
      const from = tokens.length, has = (name) => element.getAttribute(name);
      if (skipTag(element) || /^svg$/i.test(element.tagName)) return;
      const label = tidy(has("aria-label") || "");
      const states = ["aria-pressed", "aria-checked"].map((name) => has(name)).filter((state) => state != null).join();
      if (presses(element)) button = true;
      if (states) put("state", states);
      if (label) { if (button || (element.tagName === "A" && !/[\p{L}\p{N}]/u.test(element.textContent || ""))) say(label, null, button); else put("label", label); }
      if (element.tagName === "A" && has("href") != null) put("link", has("href"));
      if (element.tagName === "IMG" || ofType(element, /^image$/i)) { put("picture", has("src") || ""); say(has("alt") || "", null, button); }
      const drawn = /url\([^)]*\)/.exec(has("style") || "");
      if (drawn) put("picture", drawn[0]);
      if (ofType(element, /^(submit|button|reset)$/i)) say(String(element.value || ""), null, true);
      else if (/^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName) || element.isContentEditable) {
        if (!isSecure(element) && !ofType(element, /^(checkbox|radio|file|hidden|image|password)$/i)) tokens.push({ kind: "field", text: "", field: element, mark: mark(String((element.isContentEditable ? element.textContent : element.value) || "")).join(), held });
      } else {
        const kids = [...((element.shadowRoot && element.shadowRoot.childNodes) || []), ...(element.childNodes || [])].filter((kid) => kid.nodeType === 1 || (kid.nodeType === 3 && kid.textContent.trim()));
        for (let at = 0; at < kids.length; at += 1) {
          // (The number of a counter stands between two buttons.)
          const between = counter || Boolean(kids[at - 1] && kids[at + 1] && presses(kids[at - 1]) && presses(kids[at + 1]));
          if (!joined(kids[at])) {
            const outside = held;
            if (longRow(kids[at])) held = [...held, kids[at]];
            walk(kids[at], button, between);
            held = outside;
            continue;
          }
          // One piece of text can stand in several nodes beside each other; a number of its own before it, or behind it, is no part of its name.
          let full = "", front = null;
          for (; at < kids.length && joined(kids[at]); at += 1) {
            const one = tidy(kids[at].textContent), number = VALUE.test(one) || (kids[at].nodeType === 1 && COUNT.test(one));
            if (number && /\p{L}/u.test(full)) front ??= full;
            else if (number) { say(full, null, button); say(one, null, button, between); full = ""; continue; }
            full += kids[at].textContent;
          }
          at -= 1;
          say(full, front, button, between);
        }
      }
      ranges.set(element, [from, tokens.length]);
    };
    if (root) walk(root, false, false);
    page = { tokens, ranges };
    return page;
  };
  // Whether another row of a row's list has a text.
  const lists = new Map();
  const elsewhere = (row, base) => {
    const kidsOf = (list) => [...((list.shadowRoot && list.shadowRoot.children) || []), ...(list.children || [])];
    let list = above(row);
    while (list && list !== root && kidsOf(list).length === 1) list = above(list);
    if (!list) return false;
    if (!lists.has(list)) {
      const counts = new Map(), { tokens, ranges } = seen();
      for (const kid of kidsOf(list)) for (const text of new Set(tokens.slice(...(ranges.get(kid) ?? [0, 0])).map((token) => token.base))) if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
      lists.set(list, counts);
    }
    return lists.get(list).get(base) > 1;
  };
  // The rows around a control: a list's or a table's, and parts of the page that have one made alike beside them. Where there is none, the nearest part around
  // it that says something has to keep its name: a lone card.
  const kin = new Map();
  const listed = (element) => element.tagName === "TR" || element.tagName === "LI" || /^(row|listitem|option|treeitem)$/.test(element.getAttribute("role") || "");
  const made = (one) => [`${one.tagName}.${(one.getAttribute("class") || "").trim().split(/\s+/)[0]}`, `${one.tagName} ${[...(one.children || [])].map((kid) => kid.tagName)}`];
  const kinOf = (parent) => {
    if (!kin.has(parent)) {
      const counts = new Map();
      for (const one of parent.children) for (const way of [...made(one), ...(listed(one) ? ["listed"] : [])]) counts.set(way, (counts.get(way) ?? 0) + 1);
      kin.set(parent, counts);
    }
    return kin.get(parent);
  };
  const alike = (element) => {
    const parent = element.parentElement;
    if (!parent || /^T[DH]$/.test(element.tagName)) return false;
    return made(element).some((way) => !way.endsWith(".") && kinOf(parent).get(way) > 1);
  };
  // One of the many rows of a long list, as a chat's messages.
  const longRow = (element) => {
    const parent = element.parentElement;
    if (!parent || parent.children.length < 8 || /^T[DH]$/.test(element.tagName)) return false;
    return (listed(element) ? ["listed"] : made(element)).some((way) => !/[. ]$/.test(way) && kinOf(parent).get(way) >= 8);
  };
  const rowsOf = (control) => {
    const rows = [];
    for (let one = above(control), depth = 0; one && one !== root && depth < 10; one = above(one), depth += 1) if (listed(one) || alike(one)) rows.push(one);
    if (rows.length) return rows;
    const { tokens, ranges } = seen(), [start, end] = ranges.get(control) ?? [0, 0];
    for (let one = above(control), depth = 0; one && one !== root && depth < 10; one = above(one), depth += 1) {
      const [from, to] = ranges.get(one) ?? [0, 0];
      if ([...tokens.slice(from, start), ...tokens.slice(end, to)].some((token) => token.kind === "text" && token.base)) return [one];
    }
    return rows;
  };
  const identify = (control, rows = rowsOf(control)) => {
    const { tokens, ranges } = seen(), around = new Set();
    for (let one = control; one; one = above(one)) around.add(one);
    const parts = [control, ...rows].map((part) => {
      if (!around.has(part)) return null;
      const own = part === control, [from, to] = ranges.get(part) ?? [0, 0], [start, end] = own ? [to, to] : ranges.get(control) ?? [to, to];
      const counts = (token) => token.kind === "text" || (own && token.kind === "button");
      let there = [...tokens.slice(from, start), ...tokens.slice(end, to)].filter((token) => !own || token.kind !== "state");
      // What the long list in a large part says comes and goes: the part is what it says beside that, where it says something.
      const beside = own ? there : there.filter((token) => token.held.every((row) => around.has(row)));
      if (beside.some((token) => token.base && counts(token))) there = beside;
      const said = there.filter((token) => token.kind !== "field");
      const first = said.find((token) => token.base && counts(token));
      const name = first ? [...said.slice(0, said.indexOf(first)).filter((token) => token.number && !token.passes && counts(token)).map((token) => token.text), first.base].join(" ") : null;
      const print = (marks) => { let a = 7, b = 3; for (const one of marks) { a = Math.imul(a ^ one[0], 16777619) + 1; b = Math.imul(b + one[1], 1540483477) ^ (b >>> 15); } return `${marks.length} ${a} ${b}`; };
      return {
        part, own, name, base: first?.base, amount: first?.amount,
        shared: Boolean(first) && (own ? [part, ...rows] : [part]).some((row) => elsewhere(row, first.base)),
        all: print(said.map((token) => token.mark)),
        links: print(said.filter((token) => token.kind === "link").map((token) => token.mark)),
        fields: there.filter((token) => token.kind === "field").map((token) => [token.field, token.mark]),
        rest: first?.amount ? print(said.map((token) => (token === first ? token.rest : token.mark))) : "",
        still: first ? "" : print(said.filter((token) => !token.passes).map((token) => token.mark)),
        words: said.filter((token) => /^(text|button)$/.test(token.kind)).slice(0, 20).map((token) => token.text).join(" ").slice(0, 120),
      };
    });
    // Once a row is known by a text that no part of the page around it has too, those around it have to keep their name and no more.
    const outside = parts.slice(1);
    let known = rows.length === 1 && !listed(rows[0]) && !alike(rows[0]);
    outside.forEach((part, at) => { if (!part) return; part.outer = known; known = known || (part.name != null && !rows.slice(at + 1).some((row) => elsewhere(row, part.base))); });
    return { parts, rows, named: outside.some((part) => part && part.name != null && !part.shared) };
  };
  // The first part that is another one now, as [what it was, what it is]; null where all are what they were.
  const another = (was, now) => {
    const same = (one, other) => {
      if (!other) return false;
      const alike = one.all === other.all;
      if (one.outer && other.outer) return alike || one.name == null || one.shared || one.name === other.name;
      if (one.name != null && other.name != null && !one.shared && !other.shared) {
        return alike || (one.name === other.name && one.links === other.links && (one.amount === other.amount || Boolean(one.amount && other.amount && one.rest === other.rest)));
      }
      // Nothing names it. What is being typed, or was when a number was last used, makes it no other one.
      const named = was.named && now.named;
      if (!(one.own && named) && !(one.fields.length === other.fields.length && one.fields.every(([field, mark], at) => {
        const [there, now] = other.fields[at];
        return mark === now || (field === there && (field === focused || list.typed.get(field) === now));
      }))) return false;
      return alike || (one.name == null && other.name == null && named && one.still === other.still);
    };
    const at = was.parts.findIndex((one, index) => !same(one, now.parts[index]));
    return at < 0 ? null : [was.parts[at], now.parts[at]];
  };
  const visit = (element, depth) => {
    if (!element || element.nodeType !== 1 || skipTag(element) || hidden(element)) return;
    const kids = [];
    if (element.shadowRoot) {
      for (const child of element.shadowRoot.children) kids.push(child);
    }
    for (const child of element.children || []) kids.push(child);
    const { role, name, known, label, textTag } = factsOf(element);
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
        known,
        interactive: isInteractive,
        // The sort compares each row many times. Its ancestors are fixed for this synchronous walk.
        section: zone(element),
        contentRank: contentRank(element),
      });
    }
    for (const child of kids) visit(child, wrapper ? depth : depth + 1);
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
      secure: isSecure(field || element),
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
  // A number means the element a snapshot first gave it to, for as long as the page lives, whatever came, went or was scrolled since. An element that says
  // something else now, or that `identify` finds to be another one, gets a new one. `from` is where the numbers of a new page of the same tab begin, so that
  // one from another page means nothing here. (MOSS's browser and the extension run this in a world of their own, which the page can't see; the Playwright
  // one in the page's.)
  const list = globalThis.openskyNumbered ?? (globalThis.openskyNumbered = { next: 0, items: new Map(), numbers: new WeakMap() });
  list.typed ??= new WeakMap();
  let focused = document.activeElement;
  while (focused && focused.shadowRoot && focused.shadowRoot.activeElement) focused = focused.shadowRoot.activeElement;
  if (onlyIndex != null) {
    const item = Number.isInteger(onlyIndex) ? list.items.get(onlyIndex) : undefined;
    if (!item || item.element.isConnected === false) return [];
    const typing = seen().tokens.find((token) => token.field && token.field === focused);
    if (typing) list.typed.set(focused, typing.mark);
    const now = factsOf(item.element), other = item.id && another(item.id, identify(item.element, item.id.rows));
    if (now.role !== item.role || now.known !== item.known || other) {
      const [before, after] = other || [];
      const said = (one, part) => {
        const words = part && (part.name != null && !part.shared ? part.name + (part.amount || "") : part.words);
        return `${one.role} ${JSON.stringify(one.name || (part?.own && words) || "")}${part && !part.own && words ? ` in ${JSON.stringify(words)}` : ""}`;
      };
      const was = said(item, before), is = other && !after ? `${said(now)} in another row` : said(now, after);
      return [{ index: onlyIndex, was, changed: was === is ? `${is} with something else beside it` : is }];
    }
    const at = reach(item.element);
    return [{ ...describe({ ...item, name: now.name, rect: item.element.getBoundingClientRect() }, onlyIndex), at }];
  }
  list.next = Math.max(list.next, Number.isInteger(from) ? from : 0);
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
  for (const [index, item] of list.items) if (item.element.isConnected === false) list.items.delete(index);
  return kept.map((item) => {
    const had = list.numbers.get(item.element);
    const same = had && had.role === item.role && had.known === item.known && !(had.id && another(had.id, identify(item.element, had.id.rows)));
    if (had && !same) list.items.delete(had.index);
    const index = same ? had.index : list.next++;
    const id = item.interactive || listed(item.element) || /^T[DH]$/.test(item.element.tagName) ? identify(item.element) : null;
    const record = { index, element: item.element, role: item.role, name: item.name, known: item.known, id, depth: item.depth };
    list.numbers.set(item.element, record);
    list.items.set(index, record);
    return describe(item, index);
  });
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
    const said = String((cover.getAttribute && cover.getAttribute("aria-label")) || cover.innerText || "").trim().replace(/\s+/g, " ").slice(0, 60);
    return { covered: `${cover.tagName.toLowerCase()}${said ? ` ${JSON.stringify(said)}` : ""}` };
  };
  return reach(element);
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
