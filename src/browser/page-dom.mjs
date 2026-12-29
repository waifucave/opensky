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
  // The row a control stands in, and what names it: a page can use a row, its Delete with it, again for something else. What names it is its first piece of text
  // that is not the control's own, not in a field, and not in another button (one of `buttons`, where there is no other). A small number, a place in a list
  // or a share of a hundred names nothing: it counts, or says how far something is, and changes with each press.
  const COUNT = /^[\s×#＃(（[［]*(\p{Nd}{1,2}\+?|\p{Nd}{1,3}\s*[%％٪件個通人名回枚点本])[\s.．、)）\]］]*$/u;
  // A price, a time: what a page keeps writing anew behind a name.
  const VALUE = /^[\s\p{Sc}+−-]*\p{Nd}+([.,:٫٬．，：]\p{Nd}+)+[\s%％٪\p{Sc}]*$/u;
  const TAIL = /\s*([(（]\s*\p{Nd}{1,3}\+?\s*[件個通人名回枚点本]?\s*[)）]|[×✕]\s*\p{Nd}{1,3})$/u;
  const PLAIN = /^(B|STRONG|EM|I|MARK|CODE|BDI)$/;
  const tidy = (text) => text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().replace(/\s+/g, " ");
  // The texts in a part of the page, but the control's: the first alone, or `all`. `full` is one as it stands, `base` without the count or the value behind it.
  const textsIn = (part, control, all) => {
    const said = [], buttons = [];
    const joined = (node) => node.nodeType === 3 || (node.nodeType === 1 && node !== control && PLAIN.test(node.tagName) && !node.childElementCount);
    const walk = (node, button) => {
      const kids = [...(node.childNodes || [])].filter((kid) => kid.nodeType === 1 || kid.nodeType === 3);
      for (let at = 0; at < kids.length; at += 1) {
        const child = kids[at];
        if (joined(child)) {
          // One piece of text can stand in several nodes beside each other.
          let full = "", base = null;
          for (; at < kids.length && joined(kids[at]); at += 1) {
            const one = tidy(kids[at].textContent), count = kids[at].nodeType === 1 && COUNT.test(one);
            const named = /[\p{L}\p{N}]/u.test(full);
            if (count && !named) continue;
            if (named && base == null && (count || VALUE.test(one))) base = full;
            full += kids[at].textContent;
          }
          at -= 1;
          full = tidy(full).slice(0, 300);
          if (!/[\p{L}\p{N}]/u.test(full) || COUNT.test(full)) continue;
          base = tidy(base ?? full).replace(TAIL, "").slice(0, 120) || full;
          if (button) { if (button !== "state") buttons.push(base); } else { said.push({ base, full }); if (!all) return true; }
        } else if (child.nodeType === 1 && child !== control && !skipTag(child) && !/^(INPUT|TEXTAREA|SELECT|SVG)$/i.test(child.tagName) && !child.isContentEditable) {
          // What a button that is pressed or switched says is its state.
          const presses = child.tagName === "BUTTON" || /^(button|switch)$/.test(child.getAttribute("role") || "");
          const state = presses && (child.getAttribute("role") === "switch" || ["aria-pressed", "aria-checked"].some((name) => child.getAttribute(name) != null));
          if (walk(child, state ? "state" : button || (presses ? "button" : "")) && !all) return true;
        }
      }
      return false;
    };
    walk(part, "");
    return { said, buttons };
  };
  // What stands in the other rows of a row's list.
  const lists = new Map();
  const othersOf = (row) => {
    let via = row, list = row.parentElement;
    while (list && list !== root && list.children.length === 1) { via = list; list = list.parentElement; }
    if (!list) return [];
    if (!lists.has(list)) lists.set(list, [...list.children].map((one) => ({ one, ...textsIn(one, null, true) })));
    return lists.get(list).filter(({ one }) => one !== via);
  };
  const listed = (element) => element.tagName === "TR" || element.tagName === "LI" || /^(row|listitem|option|treeitem)$/.test(element.getAttribute("role") || "");
  // A row is a list's or a table's, or one of several parts beside each other that are made alike. Its count or value is part of its name where another row of
  // the list differs by that alone; and what a button in another row says too ("Follow") names none.
  const makes = new Map();
  const made = (element) => {
    if (!makes.has(element)) makes.set(element, `${element.tagName} ${(element.getAttribute("class") || "").trim().split(/\s+/)[0]} ${[...(element.children || [])].map((child) => child.tagName)}`);
    return makes.get(element);
  };
  const rowOf = (element) => {
    let part = null, weak = null;
    for (let one = element.parentElement, depth = 0; one && one !== root && depth < 8; one = one.parentElement, depth += 1) {
      if (!listed(one) && (part || ![one.previousElementSibling, one.nextElementSibling].some((other) => other && made(other) === made(one)))) continue;
      const { said: [text], buttons } = textsIn(one, element);
      if (text) {
        const by = text.base !== text.full && othersOf(one).some((other) => other.said.some(({ base, full }) => base === text.base && full !== text.full)) ? "full" : "base";
        part = { element: one, by, name: text[by] };
        if (listed(one)) return part;
      } else if (buttons.length && !weak) {
        const name = buttons.find((words) => !othersOf(one).some((other) => other.buttons.includes(words)));
        if (name) weak = { element: one, by: "button", name };
      }
    }
    return part || weak;
  };
  // "Follow" and "Following", "Mute" and "Unmute": one button in two states.
  const turned = (one, other) => [one, other].every((words) => /^\p{L}+$/u.test(words)) && [[one, other], [other, one]].some(([long, short]) => long.toLowerCase().includes(short.toLowerCase()));
  // What names an element's row now; null when it stands in it no longer.
  const rowNow = ({ element, row }) => {
    for (let one = element.parentElement; one; one = one.parentElement) {
      if (one !== row.element) continue;
      const { said, buttons } = textsIn(one, element);
      return row.by === "button" ? buttons.find((words) => words === row.name) ?? (buttons.some((words) => turned(words, row.name)) ? row.name : buttons[0] ?? "") : said[0]?.[row.by] ?? "";
    }
    return null;
  };
  const rowStays = (item) => !item.row || rowNow(item) === item.row.name;
  // What names a control whose words stand in parts of it (`<a><span>Milk</span></a>`), as with a row; all it says, where another one of the list begins alike.
  const wordsIn = (element, by) => {
    const { said } = textsIn(element, null, true);
    return by === "all" ? said.map(({ full }) => full).join(" ").slice(0, 300) : said[0]?.base ?? "";
  };
  const ownOf = ({ element, known, interactive: acts }) => {
    if (known || !acts || !element.childElementCount || element.tagName === "SELECT" || element.isContentEditable || isSecure(element)) return null;
    const name = wordsIn(element, "first");
    if (!name) return null;
    let row = element;
    for (let one = element, depth = 0; one && one !== root && depth < 8; one = one.parentElement, depth += 1) if (listed(one)) { row = one; break; }
    const by = othersOf(row).some((other) => other.said.some(({ base }) => base === name)) ? "all" : "first";
    return { by, name: by === "all" ? wordsIn(element, by) : name };
  };
  const ownStays = (item) => !item.own || wordsIn(item.element, item.own.by) === item.own.name;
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
  // something else now, or whose row has another name, as when a page uses it again for another one, gets a new one. `from` is where the numbers of a new page of the same tab begin, so that
  // one from another page means nothing here. (MOSS's browser and the extension run this in a world of their own, which the page can't see; the Playwright
  // one in the page's.)
  const list = globalThis.openskyNumbered ?? (globalThis.openskyNumbered = { next: 0, items: new Map(), numbers: new WeakMap() });
  if (onlyIndex != null) {
    const item = Number.isInteger(onlyIndex) ? list.items.get(onlyIndex) : undefined;
    if (!item || item.element.isConnected === false) return [];
    const now = factsOf(item.element), stays = rowStays(item);
    if (now.role !== item.role || now.known !== item.known || !stays || !ownStays(item)) {
      const said = (one, words) => `${one.role} ${JSON.stringify(one.name || (one === item ? item.own?.name : item.own && wordsIn(item.element, item.own.by).slice(0, 160)) || "")}${stays || !words ? "" : ` in ${JSON.stringify(words)}`}`;
      return [{ index: onlyIndex, was: said(item, item.row?.name), changed: said(now, stays ? "" : rowNow(item) || rowOf(item.element)?.name || "another row") }];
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
    const same = had && had.role === item.role && had.known === item.known && ownStays(had) && rowStays(had);
    if (had && !same) list.items.delete(had.index);
    const index = same ? had.index : list.next++;
    const row = item.interactive ? rowOf(item.element) : null;
    const record = { index, element: item.element, role: item.role, name: item.name, known: item.known, own: ownOf(item), row, depth: item.depth };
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
