const ROLE_NAMES = new Map([
  ["AXWindow", "standard window"],
  ["window", "standard window"],
  ["AXCloseButton", "close button"],
  ["AXMinimizeButton", "minimize button"],
  ["AXZoomButton", "zoom button"],
  ["AXFullScreenButton", "full screen button"],
  ["AXButton", "button"],
  ["button", "button"],
  ["AXTextArea", "text entry area"],
  ["AXTextField", "text field"],
  ["text", "text entry area"],
  ["AXStaticText", "text"],
  ["AXGroup", "container"],
  ["group", "group"],
  ["AXScrollArea", "scroll area"],
  ["AXScrollBar", "scroll bar"],
  ["AXValueIndicator", "value indicator"],
  ["AXMenuBar", "menu bar"],
  ["AXMenuBarItem", "menu bar item"],
  ["AXMenu", "menu"],
  ["AXMenuItem", "menu item"],
  ["AXLink", "link"],
  ["AXImage", "image"],
  ["AXCheckBox", "checkbox"],
  ["AXRadioButton", "radio button"],
  ["AXPopUpButton", "pop up button"],
  ["AXWebArea", "HTML content"],
  ["AXHeading", "heading"],
  ["AXList", "list"],
  ["AXOutline", "outline"],
  ["AXRow", "row"],
  ["AXCell", "cell"],
  ["AXColumn", "column"],
  ["AXToolbar", "toolbar"],
  ["AXSplitGroup", "split group"],
  ["AXTable", "table"],
  ["AXSlider", "slider"],
  ["AXSheet", "sheet"],
  ["AXBusyIndicator", "busy indicator"],
  ["AXProgressIndicator", "progress indicator"],
  ["AXDisclosureTriangle", "disclosure triangle"],
  ["AXComboBox", "combo box"],
  ["AXTabGroup", "tab group"],
  ["AXRadioGroup", "radio group"],
  ["AXApplication", "application"],
]);

const COLLAPSED_ROLES = new Set(["group", "split group", "container"]);

export function humanRole(role) {
  const text = String(role ?? "");
  if (ROLE_NAMES.has(text)) return ROLE_NAMES.get(text);
  const stripped = text.replace(/^AX/, "");
  return stripped.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

const FRIENDLY_ACTIONS = new Map([
  ["AXRaise", "Raise"],
  ["AXScroll", "Scroll"],
  ["AXPress", "press"],
  ["AXShowMenu", "show menu"],
  ["AXConfirm", "confirm"],
  ["AXCancel", "cancel"],
  ["AXIncrement", "increment"],
  ["AXDecrement", "decrement"],
  ["AXShowAlternateUI", "show alternate ui"],
  ["AXShowDefaultUI", "show default ui"],
  ["AXPick", "pick"],
  ["AXScrollToVisible", "scroll to visible"],
  ["AXZoomWindow", "zoom the window"],
  ["AXZoom", "zoom the window"],
  ["zoom", "zoom the window"],
  ["AXOpen", "open"],
  ["AXCopy", "Copy"],
  ["copy", "Copy"],
  ["AXDelete", "delete"],
  ["AXMinimize", "minimize"],
  ["AXClose", "close"],
]);

export function cleanActionName(name) {
  const text = String(name ?? "");
  const named = text.match(/Name:([^\n\r]*)/);
  const picked = (named ? named[1] : text.split(/\r?\n/)[0]).trim();
  return FRIENDLY_ACTIONS.get(picked) ?? picked;
}

/** `Press`, `press`, and `AXPress` are the same action. AX names stay as aliases. */
export function canonicalAction(name) {
  const cleaned = cleanActionName(name).trim();
  const folded = cleaned.toLowerCase().replace(/\s+/g, " ");
  const compact = folded.replace(/\s+/g, "");
  for (const [ax, friendly] of FRIENDLY_ACTIONS) {
    if (friendly === folded || ax.toLowerCase() === compact) return friendly;
  }
  return folded;
}

function identityOf(node) {
  const identifier = node.identifier ?? "";
  if (String(identifier) !== "") {
    return [node.role ?? "", node.subrole ?? "", identifier].join("\0");
  }
  return [node.role ?? "", node.subrole ?? "", "", node.name ?? "", node.description ?? ""].join("\0");
}

function annotate(nodes) {
  const annotated = [];
  const counts = new Map();
  // The first annotated node with each id, as `annotated.find` would return it.
  const firstById = new Map();
  let windowOrdinal = 0;
  for (const node of nodes) {
    const parent = node.parentIndex == null
      ? null
      : (sameValue(node.parentIndex) ? firstById.get(node.parentIndex) : undefined) ?? annotated[node.parentIndex];
    const parentKey = parent?.key ?? "";
    const windowRoot = parent == null && humanRole(node.role) === "standard window";
    const identity = identityOf(node);
    let siblingOrdinal;
    let key;
    if (windowRoot) {
      siblingOrdinal = windowOrdinal;
      windowOrdinal += 1;
      key = `window-root#${siblingOrdinal}`;
    } else {
      const bucket = `${parentKey}/${identity}`;
      siblingOrdinal = counts.get(bucket) ?? 0;
      counts.set(bucket, siblingOrdinal + 1);
      key = `${bucket}#${siblingOrdinal}`;
    }
    const entry = {
      ...node,
      parentKey,
      siblingOrdinal,
      key,
    };
    annotated.push(entry);
    const id = entry.driverIndex ?? entry.index;
    if (sameValue(id) && !firstById.has(id)) firstById.set(id, entry);
  }
  return annotated;
}

export function createIdTable() {
  return { byKey: new Map(), nextId: 0 };
}

function idTable(previous) {
  if (previous?.byKey instanceof Map && Number.isInteger(previous.nextId)) return previous;
  const table = createIdTable();
  for (const node of previous?.nodes ?? []) {
    if (!node.key || !Number.isInteger(node.index)) continue;
    if (!table.byKey.has(node.key)) table.byKey.set(node.key, node.index);
    table.nextId = Math.max(table.nextId, node.index + 1);
  }
  return table;
}

function blank(value) {
  return value == null || String(value).trim() === "";
}

export function isEmptyGroup(node) {
  const role = humanRole(node?.role);
  if (!COLLAPSED_ROLES.has(role)) return false;
  return blank(node.name) && blank(node.value) && blank(node.description) && blank(node.help) && blank(node.identifier) && blank(node.url);
}

function withoutApple(nodes) {
  return nodes.filter((node) => !(humanRole(node.subrole || node.role) === "menu bar item" && node.name === "Apple"));
}

function nodeId(node) {
  return node.driverIndex ?? node.index;
}

// Lookups by parent id and by id, built once per node array, so finding a node's children
// or parent is not a scan of every node. They answer exactly as the scans did: children in
// array order, the first node with an id, `===` matching (NaN, which a Map would match,
// never matches). They live only inside one exported call (`withLookups`), and a function
// that rewrites a parentIndex drops them (`forgetLookups`), so they are never stale.
let lookups = null;
let lookupDepth = 0;

function sameValue(value) {
  return value === value;
}

function withLookups(body) {
  if (lookupDepth === 0) lookups = new WeakMap();
  lookupDepth += 1;
  try {
    return body();
  } finally {
    lookupDepth -= 1;
    if (lookupDepth === 0) lookups = null;
  }
}

function lookupFor(nodes) {
  let found = lookups?.get(nodes);
  if (found) return found;
  const children = new Map();
  const byId = new Map();
  for (const node of nodes) {
    if (sameValue(node.parentIndex)) {
      const list = children.get(node.parentIndex);
      if (list) list.push(node);
      else children.set(node.parentIndex, [node]);
    }
    const id = nodeId(node);
    if (sameValue(id)) {
      const same = byId.get(id);
      if (same) same.push(node);
      else byId.set(id, [node]);
    }
  }
  found = { children, byId };
  lookups?.set(nodes, found);
  return found;
}

function forgetLookups(nodes) {
  lookups?.delete(nodes);
}

/** `nodes.filter((child) => !dropped?.has(child) && child.parentIndex === id)`, as a new array. */
function kidsWithParent(nodes, id, dropped = null) {
  const list = sameValue(id) ? lookupFor(nodes).children.get(id) : undefined;
  if (!list) return [];
  return dropped ? list.filter((child) => !dropped.has(child)) : list.slice();
}

/** `nodes.find((item) => !dropped?.has(item) && nodeId(item) === id)`. */
function firstWithId(nodes, id, dropped = null) {
  const same = sameValue(id) ? lookupFor(nodes).byId.get(id) : undefined;
  if (!same) return undefined;
  return dropped ? same.find((item) => !dropped.has(item)) : same[0];
}

function parentOf(nodes, node, dropped) {
  return firstWithId(nodes, node.parentIndex, dropped);
}

function isHosting(node) {
  return humanRole(node?.role) === "hosting view" || humanRole(node?.subrole) === "hosting view";
}

/**
 * Hosting views, including a group whose subrole is a hosting view, collapse
 * into one unlabeled container. Empty wrappers are removed so they cannot
 * take an index that the printer will skip.
 */
function simplifyNodes(nodes) {
  const dropped = new Set();
  const hostings = nodes
    .filter((node) => isHosting(node))
    .sort((a, b) => (b.depth ?? 0) - (a.depth ?? 0));
  for (const node of hostings) {
    const parent = parentOf(nodes, node, dropped);
    if (parent && isHosting(parent)) {
      const id = nodeId(node);
      for (const child of kidsWithParent(nodes, id)) child.parentIndex = node.parentIndex;
      forgetLookups(nodes);
      dropped.add(node);
      continue;
    }
    node.role = "AXGroup";
    node.subrole = "";
    node.name = "";
    node.description = "";
    node.identifier = "";
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if (dropped.has(node)) continue;
      const kids = kidsWithParent(nodes, nodeId(node), dropped);
      if (isEmptyGroup(node) && kids.length === 0) {
        dropped.add(node);
        changed = true;
      }
    }
  }
  // No container is printed around the split group, and only
  // one unlabeled container is kept between that split group and the keypad.
  changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if (dropped.has(node) || !isUnlabeledStructural(node)) continue;
      const kids = kidsWithParent(nodes, nodeId(node), dropped);
      if (kids.length !== 1) continue;
      const child = kids[0];
      const childRole = humanRole(child.role);
      const namedContainer = (childRole === "container" || childRole === "group") && !isUnlabeledStructural(child);
      if (childRole === "split group" || namedContainer) {
        liftChildren(nodes, node);
        dropped.add(node);
        changed = true;
        break;
      }
      if (isUnlabeledStructural(child)) {
        liftChildren(nodes, child);
        dropped.add(child);
        changed = true;
        break;
      }
    }
  }
  mergeEditedTitles(nodes, dropped);
  collapseScrollAreas(nodes, dropped);
  liftToolbarWrappers(nodes, dropped);
  return nodes.filter((node) => !dropped.has(node));
}

function liftToolbarWrappers(nodes, dropped) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if (dropped.has(node) || !insideToolbar(nodes, node)) continue;
      const role = humanRole(node.role);
      if (role !== "container" && role !== "group") continue;
      if (!blank(node.name) || !blank(node.description)) continue;
      const id = nodeId(node);
      const kids = kidsWithParent(nodes, id, dropped);
      if (!kids.length) continue;
      for (const child of kids) child.parentIndex = node.parentIndex;
      forgetLookups(nodes);
      dropped.add(node);
      changed = true;
      break;
    }
  }
  for (const node of nodes) {
    if (dropped.has(node) || !insideToolbar(nodes, node)) continue;
    if (humanRole(node.role) !== "menu button") continue;
    if (blank(node.name) && blank(node.description) && blank(node.help)) dropped.add(node);
  }
}

function isDashLabel(value) {
  return /^[\u2010-\u2015\u2212\-–—]$/.test(String(value ?? "").trim());
}

/** The edited-document marker is its own disabled text node; it is printed on the title. */
function mergeEditedTitles(nodes, dropped) {
  for (const node of nodes) {
    if (dropped.has(node) || humanRole(node.role) !== "standard window") continue;
    const title = String(node.name ?? "");
    if (!title) continue;
    const kids = kidsWithParent(nodes, nodeId(node), dropped);
    const dash = kids.find((child) => humanRole(child.role) === "text" && (child.states ?? []).includes("disabled") && (isDashLabel(child.name) || isDashLabel(child.value)));
    const titled = kids.find((child) => child !== dash && humanRole(child.role) === "text" && (String(child.name ?? "") === title || String(child.value ?? "") === title));
    if (!dash || !titled) continue;
    const mark = String(isDashLabel(dash.name) ? dash.name : dash.value).trim();
    titled.name = `${mark} ${title}`;
    titled.value = "";
    titled.states = (titled.states ?? []).filter((state) => state !== "disabled");
    dropped.add(dash);
  }
}

function isScrollChrome(node) {
  const role = humanRole(node.role);
  return role === "scroll bar" || role === "value indicator";
}

/** Drop a scroll area that only holds scroll bars, and a scroll area whose only content is another scroll area. */
function collapseScrollAreas(nodes, dropped) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if (dropped.has(node) || humanRole(node.role) !== "scroll area") continue;
      const kids = kidsWithParent(nodes, nodeId(node), dropped);
      const content = kids.filter((child) => !isScrollChrome(child));
      const parent = firstWithId(nodes, node.parentIndex, dropped);
      if (parent && humanRole(parent.role) === "image") {
        for (const kid of kids) dropped.add(kid);
        dropped.add(node);
        changed = true;
        break;
      }
      if (kids.length > 0 && content.length === 0) {
        for (const kid of kids) dropped.add(kid);
        dropped.add(node);
        changed = true;
        break;
      }
      if (content.length === 1 && humanRole(content[0].role) === "scroll area") {
        content[0].parentIndex = node.parentIndex;
        forgetLookups(nodes);
        for (const kid of kids) if (kid !== content[0]) dropped.add(kid);
        dropped.add(node);
        changed = true;
        break;
      }
    }
  }
}

function isUnlabeledStructural(node) {
  const role = humanRole(node?.role);
  if (role !== "container" && role !== "group") return false;
  return blank(node.name) && blank(node.value) && blank(node.description) && blank(node.help) && blank(node.identifier) && blank(node.url);
}

function liftChildren(nodes, node) {
  const id = nodeId(node);
  for (const child of kidsWithParent(nodes, id)) child.parentIndex = node.parentIndex;
  forgetLookups(nodes);
}

function wouldPrint(node, parent) {
  const role = visibleRole(node);
  if (role === "menu bar item" && node.name === "Apple") return false;
  if (parent
    && humanRole(parent.role) !== "standard window"
    && node.name
    && node.name === parent.name
    && humanRole(node.role) === "text") return false;
  return true;
}

/** Printed elements, in the same order formatTree emits them. */
function nodesInPrintOrder(nodes, snapshot) {
  const frame = snapshot.window;
  const title = windowTitle(snapshot);
  const printed = [];
  const visit = (node, inWeb = false) => {
    const web = inWeb || inWebContent(node);
    const kids = orderedChildren(nodes, node, frame, web, title);
    if (isEmptyGroup(node) && kids.length === 0) return;
    const parent = firstWithId(nodes, node.parentIndex);
    if (wouldPrint(node, parent) && !omittedFromTree(node, nodes)) printed.push(node);
    for (const child of kids) visit(child, web);
  };
  const windowRoots = [];
  const menuRoots = [];
  for (const node of roots(nodes)) {
    if (humanRole(node.role) === "menu bar") menuRoots.push(node);
    else windowRoots.push(node);
  }
  for (const node of windowRoots) visit(node);
  for (const node of menuRoots) visit(node);
  return printed;
}

export function assignStableIds(snapshot, previous) {
  return withLookups(() => assignStableIdsAt(snapshot, previous));
}

function assignStableIdsAt(snapshot, previous) {
  const table = idTable(previous);
  const simplified = annotate(simplifyNodes(withoutApple(snapshot.nodes ?? []).map((node) => ({
    ...node,
    driverIndex: node.driverIndex ?? node.index,
    ...(snapshot.hidden && node.parentIndex == null && humanRole(node.role).includes("window")
      ? { presentedRole: "dialog" }
      : {}),
  }))));
  const printed = nodesInPrintOrder(simplified, snapshot);
  const fresh = table.byKey.size === 0 && table.nextId === 0;
  const used = new Set(table.byKey.values());
  const nodes = printed.map((node, ordinal) => {
    let index = table.byKey.get(node.key);
    if (!Number.isInteger(index)) {
      index = fresh ? ordinal : table.nextId;
      while (used.has(index)) index += 1;
      table.byKey.set(node.key, index);
      table.nextId = Math.max(table.nextId, index + 1);
    }
    used.add(index);
    return { ...node, index };
  });
  const focused = nodes.find((node) => node.driverIndex === snapshot.focusedIndex);
  // (With what isn't printed, for `surelySame`.)
  return Object.defineProperty({
    ...snapshot,
    nodes,
    focusedIndex: focused ? focused.index : null,
  }, "keyed", { value: simplified });
}

/** The keys that mean the same element in two readings of a window for sure; null when both read alike from end to end. A key counts an element among its
 *  like siblings, so where there are several of them on its way, or a row without a name that says something else now, it can have come to mean another. */
export function surelySame(had, now) {
  const a = had.keyed ?? had.nodes, b = now.keyed ?? now.nodes;
  const words = (node) => `${node.key}\0${node.name ?? ""}\0${node.value ?? ""}`;
  if (a.length === b.length && a.every((node, at) => words(node) === words(b[at]))) return null;
  const look = (nodes) => {
    const like = new Map(), below = new Map();
    for (const node of nodes) {
      const bucket = node.key.slice(0, node.key.lastIndexOf("#"));
      like.set(bucket, (like.get(bucket) ?? 0) + 1);
      if (!below.has(node.parentKey)) below.set(node.parentKey, []);
      below.get(node.parentKey).push(node);
    }
    const said = (key) => (below.get(key) ?? []).map((node) => words(node) + said(node.key)).join("\x01");
    return { only: (node) => like.get(node.key.slice(0, node.key.lastIndexOf("#"))) === 1, said };
  };
  const first = look(a), second = look(b);
  const sure = new Set();
  for (const node of a) {
    if (!first.only(node) || !second.only(node) || (node.parentKey && !sure.has(node.parentKey))) continue;
    if (/\b(row|cell|item)\b/.test(humanRole(node.role)) && blank(node.name) && blank(node.identifier) && first.said(node.key) !== second.said(node.key)) continue;
    sure.add(node.key);
  }
  return sure;
}

export function windowTitle(snapshot) {
  if (snapshot.windowTitle) return snapshot.windowTitle;
  const found = (snapshot.nodes ?? []).find((node) => humanRole(node.role) === "standard window");
  return found?.name ?? "";
}

function appLabel(snapshot) {
  return snapshot.appName || snapshot.app || "";
}

function childrenOf(nodes, parent) {
  return kidsWithParent(nodes, parent.driverIndex ?? parent.index);
}

function onScreenNode(node, frame) {
  const bounds = node.bounds;
  if (!bounds || !frame?.width || !frame?.height) return true;
  return bounds.x < frame.width && bounds.x + bounds.width > 0 && bounds.y < frame.height && bounds.y + bounds.height > 0;
}

function linkHeavy(node, nodes) {
  const kids = childrenOf(nodes, node);
  if (kids.length < 4) return false;
  const heavy = kids.filter((kid) => {
    const role = humanRole(kid.role);
    return role === "link" || role === "table" || role === "row" || role === "cell";
  }).length;
  return heavy / kids.length >= 0.5;
}

function inWebContent(node) {
  const role = humanRole(node?.role);
  return role === "html content" || String(node?.role ?? "").includes("WebArea");
}

function isChromeNode(node) {
  const role = visibleRole(node);
  return role === "close button" || role === "minimize button" || role === "zoom button" || role === "full screen button";
}

function byDriverIndex(a, b) {
  return (a.driverIndex ?? a.index) - (b.driverIndex ?? b.index);
}

function contentRank(node, nodes, frame, inWeb = false, windowTitle = "", parent = null) {
  const role = visibleRole(node);
  const axRole = humanRole(node.role);
  const name = String(node.name ?? "").toLowerCase();
  const visible = inWeb || onScreenNode(node, frame) ? 0 : 20;
  let rank = 3;
  const chrome = isChromeNode(node);
  const realToolbar = axRole === "toolbar";
  const parentIsWindow = parent && humanRole(parent.role) === "standard window";
  if (role === "heading") rank = 0;
  else if (realToolbar) rank = 5;
  else if (chrome) rank = 6;
  else if (parentIsWindow && role === "text") rank = 3;
  else if (role === "text" || role === "text entry area" || role === "text field") rank = 1;
  else if (role.includes("landmark main") || name === "main" || name === "article" || role === "html content") rank = 1;
  else if (linkHeavy(node, nodes) || role === "link" || role === "table") rank = 8;
  else if (role.includes("navigation") || role === "menu bar" || name.includes("table of contents") || name === "navigation") rank = 9;
  if (realToolbar || chrome) return rank;
  return rank + visible;
}

/** Window siblings stay in accessibility order. Chrome stays where it is, and a toolbar is placed immediately before it. */
function orderWindowChildren(kids, nodes, frame, inWeb, windowTitle, parent) {
  const ax = [...kids].sort(byDriverIndex);
  const firstChrome = ax.findIndex((node) => isChromeNode(node));
  if (firstChrome < 0) {
    return ax.sort((a, b) => contentRank(a, nodes, frame, inWeb, windowTitle, parent) - contentRank(b, nodes, frame, inWeb, windowTitle, parent) || byDriverIndex(a, b));
  }
  const before = [];
  const chrome = [];
  const after = [];
  let toolbar = null;
  for (let index = 0; index < ax.length; index += 1) {
    const node = ax[index];
    if (humanRole(node.role) === "toolbar") {
      toolbar = node;
      continue;
    }
    if (isChromeNode(node)) {
      chrome.push(node);
      continue;
    }
    if (index < firstChrome) before.push(node);
    else after.push(node);
  }
  return [...before, ...(toolbar ? [toolbar] : []), ...chrome, ...after];
}

function orderedChildren(nodes, parent, frame, inWeb = false, windowTitle = "") {
  const web = inWeb || inWebContent(parent);
  const kids = childrenOf(nodes, parent);
  if (parent && humanRole(parent.role) === "standard window" && !web) {
    return orderWindowChildren(kids, nodes, frame, web, windowTitle, parent);
  }
  return kids.sort((a, b) => contentRank(a, nodes, frame, web, windowTitle, parent) - contentRank(b, nodes, frame, web, windowTitle, parent) || byDriverIndex(a, b));
}

const QUIET_ACTIONS = new Set(["press", "show menu", "scroll to visible"]);

function roots(nodes) {
  return nodes.filter((node) => node.parentIndex == null);
}

function visibleRole(node, parent) {
  const ax = humanRole(node.role);
  const sub = humanRole(node.subrole);
  if (ax === "radio button") return "radio button";
  if (sub === "close button" || sub === "minimize button" || sub === "zoom button" || sub === "full screen button") return sub;
  if (node.subrole === "AXIncrementArrow" || node.subrole === "AXDecrementArrow" || node.subrole === "AXIncrementPage" || node.subrole === "AXDecrementPage") {
    const described = String(node.roleDescription ?? "").trim();
    if (described) return described;
    if (node.subrole === "AXIncrementArrow") return "increment arrow button";
    if (node.subrole === "AXDecrementArrow") return "decrement arrow button";
    if (node.subrole === "AXIncrementPage") return "increment page button";
    return "decrement page button";
  }
  if (ax === "button") return "button";
  const role = sub && sub !== ax ? sub : ax;
  const inToolbar = Boolean(parent && humanRole(parent.role) === "toolbar") || sub === "toolbar button";
  if (inToolbar && (role === "segment" || role === "checkbox" || ax === "checkbox")) return "button";
  if (role === "segment") return "checkbox";
  return role;
}

function hasRichDescendant(nodes, node) {
  const pending = [...childrenOf(nodes, node)];
  const seen = new Set();
  while (pending.length) {
    const child = pending.pop();
    const id = nodeId(child);
    if (seen.has(id)) continue;
    seen.add(id);
    if (child.rich === true) return true;
    pending.push(...childrenOf(nodes, child));
  }
  return false;
}

function omittedFromTree(node, nodes) {
  if (!insideToolbar(nodes, node)) return false;
  return humanRole(node.role) === "menu button" && blank(node.name) && blank(node.description) && blank(node.help);
}

function hasChromeChild(nodes, node) {
  return childrenOf(nodes, node).some((child) => isChromeNode(child));
}

function ancestorOf(nodes, node) {
  return firstWithId(nodes, node.parentIndex) ?? null;
}

function insideToolbar(nodes, node) {
  const seen = new Set();
  let current = node;
  while (current && !seen.has(nodeId(current))) {
    seen.add(nodeId(current));
    if (humanRole(current.role) === "toolbar") return true;
    current = ancestorOf(nodes, current);
  }
  return false;
}

function hasRoleDescendant(nodes, node, roles) {
  const pending = [...childrenOf(nodes, node)];
  const seen = new Set();
  while (pending.length) {
    const child = pending.pop();
    const id = nodeId(child);
    if (seen.has(id)) continue;
    seen.add(id);
    if (roles.has(humanRole(child.role))) return true;
    pending.push(...childrenOf(nodes, child));
  }
  return false;
}

function contentLeaves(nodes, node) {
  const leaves = [];
  const pending = [...childrenOf(nodes, node)];
  const seen = new Set();
  while (pending.length) {
    const child = pending.pop();
    const id = nodeId(child);
    if (seen.has(id)) continue;
    seen.add(id);
    const role = humanRole(child.role);
    if (role === "container" || role === "group" || role === "radio group" || isScrollChrome(child)) {
      pending.push(...childrenOf(nodes, child));
      continue;
    }
    leaves.push(child);
  }
  return leaves;
}

function formatLine(node, depth, showBounds, parent, nodes = []) {
  const pad = "\t".repeat(depth);
  const sourceRole = humanRole(node.role);
  const sourceSub = humanRole(node.subrole);
  const toolbar = insideToolbar(nodes, node);
  if (omittedFromTree(node, nodes)) return "";
  let role = node.presentedRole || (sourceRole === "radio button" ? "radio button" : visibleRole(node, parent));
  if (role === "toolbar button") role = "button";
  if (toolbar && sourceRole !== "radio button" && sourceRole !== "button" && (sourceRole === "checkbox" || sourceSub === "segment" || sourceRole === "search field")) role = "button";
  const radioHeader = toolbar && sourceRole === "radio group";
  if (radioHeader) role = "";
  if (role === "menu bar item" && node.name === "Apple") return "";
  if (role === "menu bar item") return `${pad}${node.index} ${node.name ?? ""}`.trimEnd();
  const flags = [];
  const states = node.states ?? [];
  const numeric = node.value != null && node.value !== "" && Number.isFinite(Number(node.value));
  if (states.includes("disabled")) flags.push("disabled");
  if (states.includes("settable") || states.includes("editable") || ((role === "scroll bar" || role === "ruler marker" || role === "value indicator") && numeric)) flags.push("settable");
  if (states.includes("expanded")) flags.push("expanded");
  if (node.showsSelected === true) flags.push("selected");
  if ((role === "scroll bar" || role === "ruler marker" || role === "value indicator") && numeric) flags.push("float");
  const flagText = flags.length ? ` (${flags.join(", ")})` : "";
  const described = ["checkbox", "color well", "combo box"].includes(role);
  const structural = role === "container" || role === "split group" || role === "group";
  const ident = !blank(node.identifier) && !String(node.identifier).includes("_NS:") ? String(node.identifier) : "";
  const richText = node.rich === true && role === "text entry area" && !ident && blank(node.name) && !blank(node.value);
  let hideValue = false;
  if (richText) hideValue = true;
  else if (role === "text" && blank(node.name) && !blank(node.value) && !/[\n\r]/.test(String(node.value))) hideValue = true;
  let name = "";
  if (structural) {
    const primary = !blank(node.name) ? String(node.name) : ident || (!blank(node.description) ? String(node.description) : "");
    const secondary = [node.description, ident, node.name].map((value) => (blank(value) ? "" : String(value))).find((value) => value && value !== primary);
    name = primary ? ` ${primary}${secondary ? `, ${secondary}` : ""}` : "";
  } else if (hideValue && (role === "text" || richText)) {
    name = ` ${String(node.value)}`;
  } else if (!described && !blank(node.name)) {
    name = ` ${node.name}`;
  }
  const helpText = blank(node.help) ? "" : String(node.help);
  const sameId = ident && (ident === node.name || ident === node.description || (structural && name.includes(ident)));
  const identity = [];
  const idField = ident && !structural && !sameId ? `ID: ${ident}` : "";
  let valueField = "";
  if ((role === "scroll bar" || role === "value indicator") && numeric) valueField = String(node.value);
  else if (!hideValue && !blank(node.value)) valueField = `Value: ${node.value}`;
  const idBeforeValue = /[\r\n]/.test(String(node.value ?? "")) || (node.rich === true && Boolean(idField));
  if (idBeforeValue) {
    if (idField) identity.push(idField);
    if (valueField) identity.push(valueField);
  } else {
    if (valueField) identity.push(valueField);
    if (idField) identity.push(idField);
  }
  const urlFollower = !blank(node.url) ? `URL: ${node.url}` : "";
  const descText = !blank(node.description) ? String(node.description) : (described && !blank(node.name) ? String(node.name) : "");
  const inToolbar = toolbar || humanRole(node.subrole) === "toolbar button";
  const popup = role === "pop up button";
  const popupBare = popup && blank(node.help) && blank(node.value) && !ident;
  if (popupBare && blank(node.name) && descText) name = ` ${descText}`;
  if (radioHeader && blank(node.name) && descText) name = ` ${descText}`;
  const namedFromDescription = toolbar && role === "button" && (node.states ?? []).includes("disabled") && blank(node.help) && blank(node.details) && blank(node.name) && Boolean(descText);
  if ((sourceRole === "search field" || namedFromDescription) && blank(name) && descText) {
    name = ` ${descText}`;
  }
  const wantsDescription = !popupBare && !radioHeader && !namedFromDescription && sourceRole !== "search field" && !structural && descText && (inToolbar || described || blank(node.name) || descText !== node.name);
  const leading = [];
  const showHelp = !radioHeader && helpText && helpText !== String(node.name ?? "") && helpText !== descText;
  if (wantsDescription && (showHelp || identity.length || inToolbar || described || !blank(node.name))) {
    leading.push(`Description: ${descText}`);
    if (name === ` ${descText}`) name = "";
  } else if (wantsDescription && blank(name)) name = ` ${descText}`;
  if (showHelp) leading.push(`Help: ${helpText}`);
  const detailTitle = String(node.details || node.name || "");
  if (toolbar && role === "button" && detailTitle && detailTitle !== descText) {
    leading.push(`Details: ${detailTitle}`);
    if (name === ` ${detailTitle}`) name = "";
  }
  const actions = (node.actions ?? []).map(cleanActionName).filter((item) => item && !QUIET_ACTIONS.has(item));
  if ((role.includes("window") || role === "dialog") && !actions.includes("Raise")) actions.push("Raise");
  if (role === "scroll area") {
    const hadScroll = actions.some((item) => /scroll/i.test(item));
    const other = actions.filter((item) => !/scroll/i.test(item));
    const bars = childrenOf(nodes, node).some((child) => humanRole(child.role) === "scroll bar");
    actions.length = 0;
    if (hadScroll && other.length === 0 && bars) actions.push("Scroll Left", "Scroll Right", "Scroll Up", "Scroll Down");
    else actions.push(...other);
  }
  if (role === "ruler marker" && !actions.some((item) => item.toLowerCase() === "delete")) actions.push("Delete");
  const shown = actions.map((item) => {
    const titled = { confirm: "Confirm", delete: "Delete", increment: "Increment", decrement: "Decrement", cancel: "Cancel" };
    return titled[item.toLowerCase()] ?? item;
  });
  const actionText = shown.length ? [`Secondary Actions: ${shown.join(", ")}`] : [];
  const documentWindow = (role.includes("window") || role === "dialog") && hasChromeChild(nodes, node);
  const extras = documentWindow
    ? [...leading, ...(urlFollower ? [urlFollower] : []), ...identity, ...actionText]
    : [...leading, ...identity, ...actionText, ...(urlFollower ? [urlFollower] : [])];
  const bounds = showBounds && node.bounds
    ? ` bounds=${node.bounds.x},${node.bounds.y},${node.bounds.width},${node.bounds.height}`
    : "";
  const extraText = extras.length ? `${name ? "," : ""} ${extras.join(", ")}` : "";
  const roleText = role ? `${role}${flagText}` : flagText.trim();
  return `${pad}${node.index} ${roleText}${name}${extraText}${bounds}`;
}

const TREE_CHAR_BUDGET = 15000;
/** At most this much of it is kept for what is around a web page. */
const AROUND_PAGE = 6000;
const CUT_SPACE = 96; // room for the omission count and the next call
const lengthOf = (lines) => lines.reduce((sum, line) => sum + line.length + 1, 0);

// Continue in ordinary window/menu order, even when one element alone fills a page.
// Offsets are in the rendered body, never element numbers. Every call reads the app anew.
function treePage(lines, offset, budget, read) {
  const size = Math.max(0, lengthOf(lines) - 1);
  if (offset >= size) return "[End of the current list. Read again without offset if the window changed.]";
  const room = budget - (offset + budget < size ? CUT_SPACE : 0);
  if (room < 2) return "[No room for the list. Read the window again after changing focus.]";
  let start = 0, text = "";
  for (const line of lines) {
    const end = start + line.length + 1;
    if (end > offset) {
      text += line.slice(Math.max(0, offset - start), offset + room - start);
      if (end <= offset + room && end <= size) text += "\n";
      if (end >= offset + room) break;
    }
    start = end;
  }
  if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  const next = offset + text.length;
  return next < size ? `${text}\n[… ${size - next} characters left. ${read}({offset:${next}})]` : text;
}

export function formatTree(snapshot, options = {}) {
  return withLookups(() => formatTreeAt(snapshot, options));
}

function formatTreeAt(snapshot, options = {}) {
  const showBounds = options.showBounds === true;
  const nodes = snapshot.nodes ?? [];
  const header = `Window: ${JSON.stringify(windowTitle(snapshot))}, App: ${appLabel(snapshot)}.`;
  const frame = snapshot.window;
  const title = windowTitle(snapshot);
  const collect = (node, depth, into, inWeb = false) => {
    const web = inWeb || inWebContent(node);
    if (isEmptyGroup(node) && orderedChildren(nodes, node, frame, web, title).length === 0) {
      for (const child of orderedChildren(nodes, node, frame, web, title)) collect(child, depth, into, web);
      return;
    }
    const parent = firstWithId(nodes, node.parentIndex);
    const duplicateText = parent
      && humanRole(parent.role) !== "standard window"
      && node.name
      && node.name === parent.name
      && humanRole(node.role) === "text";
    const line = formatLine(node, depth, showBounds, parent, nodes);
    if (!duplicateText && line) { if (inWeb) ofPage.add(into.length); into.push(line); options.seen?.set(node.index, line); }
    const childDepth = line ? depth + 1 : depth;
    for (const child of orderedChildren(nodes, node, frame, web, title)) collect(child, childDepth, into, web);
  };
  const windowLines = [];
  const menuLines = [];
  /** The window's lines that are inside a web page. */
  const ofPage = new Set();
  for (const node of roots(nodes)) {
    const into = humanRole(node.role) === "menu bar" ? menuLines : windowLines;
    collect(node, 0, into);
  }
  const hasFocus = !options.omitFocus && Number.isInteger(snapshot?.focusedIndex);
  const budget = options.budget ?? TREE_CHAR_BUDGET;
  let focus = hasFocus ? focusLine(snapshot) : "";
  // A focused field can itself fill the whole budget. Its value belongs to the paged row too.
  if (hasFocus && header.length + focus.length + CUT_SPACE + 4 >= budget) {
    focus = `The focused UI element is ${snapshot.focusedIndex}`;
  }
  const fixed = hasFocus ? [header, focus] : [header];
  let used = fixed.reduce((sum, line) => sum + line.length + 1, 0);
  const keptMenu = [];
  let reserved = 0;
  for (const line of menuLines) {
    if (reserved + line.length + 1 > 3000) break;
    keptMenu.push(line);
    reserved += line.length + 1;
  }
  const read = options.screen ? "cua.screen.getState" : "app.getAXState";
  if (Number.isSafeInteger(options.offset) && options.offset >= 0) {
    const part = treePage([...windowLines, ...menuLines], options.offset, budget - used - 1, read);
    const page = hasFocus ? [header, part, "", focus].join("\n") : [header, part, ""].join("\n");
    if (!options.onPage) return page;
    options.onPage(page);
  }
  const total = windowLines.length + menuLines.length;
  const windowSize = lengthOf(windowLines);
  const cut = used + windowSize + reserved > budget || keptMenu.length < menuLines.length;
  const available = cut ? budget - CUT_SPACE : budget;
  const bodyLimit = Math.max(used, available - reserved);
  const body = [];
  let firstMissing, offset;
  function missing() {
    if (firstMissing !== undefined) return;
    firstMissing = body.length;
    offset = lengthOf(body);
  }
  // Give up page lines before the browser's own tabs and address field.
  const around = Math.min(lengthOf(windowLines.filter((_, at) => !ofPage.has(at))), AROUND_PAGE);
  const pageLimit = used + windowSize > bodyLimit ? bodyLimit - around : Infinity;
  let ofPageUsed = used;
  for (const [at, line] of windowLines.entries()) {
    if (ofPage.has(at)) {
      ofPageUsed += line.length + 1;
      if (ofPageUsed > pageLimit) { missing(); continue; }
    }
    if (used + line.length + 1 > bodyLimit) { missing(); break; }
    body.push(line);
    used += line.length + 1;
  }
  for (const line of keptMenu) {
    if (used + line.length + 1 > available) { missing(); break; }
    body.push(line);
    used += line.length + 1;
  }
  if (body.length < total) {
    missing();
    const left = total - body.length;
    body.splice(firstMissing, 0, `[… ${left} of ${total} lines omitted. ${read}({offset:${offset}})]`);
  }
  if (!hasFocus) return `${[header, ...body].join("\n")}\n`;
  return [header, ...body, "", focus].join("\n");
}

function focusLine(snapshot) {
  if (!Number.isInteger(snapshot?.focusedIndex)) return "The focused UI element is none";
  const node = (snapshot.nodes ?? []).find((item) => item.index === snapshot.focusedIndex);
  if (!node) return `The focused UI element is ${snapshot.focusedIndex}`;
  const parent = firstWithId(snapshot.nodes ?? [], node.parentIndex);
  const body = formatLine(node, 0, false, parent, snapshot.nodes ?? []).replace(/^\d+\s/, "");
  return `The focused UI element is ${snapshot.focusedIndex} ${body}`;
}

function changedFields(prior, node) {
  const fields = ["value", "name", "description", "help", "url", "identifier"];
  const changed = [];
  for (const field of fields) {
    if (String(prior[field] ?? "") !== String(node[field] ?? "")) changed.push(field);
  }
  if (String(prior.presentedRole ?? "") !== String(node.presentedRole ?? "")) changed.push("presentedRole");
  const actions = (item) => (item.actions ?? []).map(cleanActionName).join("|");
  if (actions(prior) !== actions(node)) changed.push("actions");
  const states = (item) => (item.states ?? []).join("|");
  if (states(prior) !== states(node)) changed.push("states");
  return changed;
}

function idRanges(ids) {
  const sorted = [...ids].filter((id) => Number.isInteger(id)).sort((a, b) => a - b);
  const ranges = [];
  let start = null;
  let prev = null;
  for (const id of sorted) {
    if (start == null) {
      start = id;
      prev = id;
      continue;
    }
    if (id === prev + 1) {
      prev = id;
      continue;
    }
    ranges.push(start === prev ? String(start) : `${start}-${prev}`);
    start = id;
    prev = id;
  }
  if (start != null) ranges.push(start === prev ? String(start) : `${start}-${prev}`);
  return ranges.join(", ");
}

function normalizeTree(text) {
  return String(text ?? "")
    .replace(/\n+The focused UI element is[\s\S]*$/, "")
    .replace(/(^|\n)(\t*)\d+\s/g, "$1$2");
}

// Format the fresh snapshot once. Keep its complete line map (including lines past the
// budget) only for the duration of this read. No lookup or rendered row survives it.
export function renderTreeRead(previous, next, options = {}) {
  return withLookups(() => {
    const compare = previous?.read && !options.disableDiff && options.offset === undefined;
    let page;
    const seen = compare ? new Map() : null;
    const full = formatTreeAt(next, { ...options, seen, onPage: (part) => { page = part; } });
    const same = Boolean(previous?.fullText) && normalizeTree(previous.fullText) === normalizeTree(full);
    const rendered = compare
      ? diffTreesAt(same ? next : previous.snapshot, next, options, { full, seen })
      : { kind: "full", text: page ?? full };
    return { full, same, rendered };
  });
}

export function diffTrees(previous, next, options = {}) {
  return withLookups(() => diffTreesAt(previous, next, options));
}

function diffTreesAt(previous, next, options, current) {
  if (!previous) return { kind: "full", text: formatTree(next, options) };
  const title = windowTitle(next);
  const focus = options.omitFocus || !Number.isInteger(next.focusedIndex) ? "" : focusLine(next);
  const unchanged = () => {
    const lead = `There has been no change in the accessibility tree for Window: ${JSON.stringify(title)}.`;
    return { kind: "diff", text: focus ? `${lead}\n${focus}` : lead };
  };
  if (previous === next) return unchanged();
  const oldNodes = annotate(previous.nodes ?? []);
  const newNodes = annotate(next.nodes ?? []);
  const oldByKey = new Map(oldNodes.map((node) => [node.key, node]));
  const newByKey = new Map(newNodes.map((node) => [node.key, node]));
  const removed = [];
  const added = [];
  const changed = [];
  for (const node of oldNodes) {
    if (!newByKey.has(node.key)) removed.push(node);
  }
  for (const node of newNodes) {
    const prior = oldByKey.get(node.key);
    if (!prior) {
      added.push(node);
      continue;
    }
    if (changedFields(prior, node).length) changed.push({ prior, node });
  }
  const removedVisible = removed.filter((node) => !isEmptyGroup(node));
  const addedVisible = added.filter((node) => !isEmptyGroup(node));
  const changedVisible = changed.filter((item) => !isEmptyGroup(item.node) || !isEmptyGroup(item.prior));
  if (!removedVisible.length && !addedVisible.length && !changedVisible.length) {
    return unchanged();
  }
  const presentationOnly = !removedVisible.length && !addedVisible.length && changedVisible.every(({ prior, node }) => {
    const fields = changedFields(prior, node);
    return fields.length === 1 && fields[0] === "presentedRole";
  });
  if (presentationOnly) {
    const lines = [
      `The following is a diff from the previous accessibility tree for Window: ${JSON.stringify(title)} with ~ and + representing changed and added elements, respectively. Removed elements are summarized by ID range.`,
    ];
    for (const item of changedVisible) {
      const parent = firstWithId(next.nodes ?? [], item.node.parentIndex);
      const line = formatLine(item.node, item.node.depth ?? 0, false, parent, next.nodes ?? []);
      if (line) lines.push(`~${line}`);
    }
    if (focus) lines.push(focus);
    return { kind: "diff", text: lines.join("\n") };
  }
  return changesOnly(previous, next, title, focus, options, current);
}

// What changed between two lists of one window, line by line as they are printed; the whole list again when that is not
// clearly shorter. An element keeps its number, so the numbers of what is not repeated still hold.
function changesOnly(previous, next, title, focus, options, current) {
  const now = current?.seen ?? new Map();
  const full = { kind: "full", text: current?.full ?? formatTree(next, { ...options, seen: now }) };
  if (windowTitle(previous) !== title) return full;
  const was = new Map();
  formatTree(previous, { ...options, seen: was });
  const lines = [
    `The following is a diff from the previous accessibility tree for Window: ${JSON.stringify(title)} with ~ and + representing changed and added elements, respectively. Removed elements are summarized by ID range.`,
  ];
  for (const [index, line] of now) {
    if (was.get(index) !== line) lines.push(`${was.has(index) ? "~" : "+"}${line}`);
  }
  const gone = [...was.keys()].filter((index) => !now.has(index));
  if (gone.length) lines.push(`Removed: ${idRanges(gone)}`);
  if (focus) lines.push(focus);
  const text = lines.join("\n");
  return text.length * 2 < full.text.length ? { kind: "diff", text } : full;
}

export function findNode(snapshot, index) {
  return snapshot?.nodes?.find((node) => node.index === index) ?? null;
}

export function treeSignature(snapshot) {
  return (snapshot?.nodes ?? [])
    .filter((node) => !isEmptyGroup(node))
    .map((node) => [node.role, node.name ?? "", node.value ?? "", node.description ?? "", (node.actions ?? []).map(cleanActionName).join(",")].join("\u001f"))
    .join("\u001e");
}
