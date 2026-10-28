const ROLE_NAMES = new Map([
  ["AXWindow", "standard window"],
  ["window", "standard window"],
  ["AXButton", "button"],
  ["button", "button"],
  ["AXTextArea", "text entry area"],
  ["AXTextField", "text field"],
  ["text", "text entry area"],
  ["AXStaticText", "text"],
  ["AXGroup", "group"],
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

const COLLAPSED_ROLES = new Set(["group", "split group"]);

export function humanRole(role) {
  const text = String(role ?? "");
  if (ROLE_NAMES.has(text)) return ROLE_NAMES.get(text);
  const stripped = text.replace(/^AX/, "");
  return stripped.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

const FRIENDLY_ACTIONS = new Map([
  ["AXRaise", "raise"],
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
  ["AXZoomWindow", "zoom"],
  ["AXOpen", "open"],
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

function annotate(nodes) {
  const annotated = [];
  const counts = new Map();
  let windowOrdinal = 0;
  for (const node of nodes) {
    const parent = node.parentIndex == null
      ? null
      : annotated.find((item) => (item.driverIndex ?? item.index) === node.parentIndex) ?? annotated[node.parentIndex];
    const parentKey = parent?.key ?? "";
    const windowRoot = parent == null && humanRole(node.role) === "standard window";
    const identity = node.identifier ? `${node.role}:id:${node.identifier}` : `${node.role}:${node.name}`;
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
    annotated.push({
      ...node,
      parentKey,
      siblingOrdinal,
      key,
    });
  }
  return annotated;
}

function blank(value) {
  return value == null || String(value).trim() === "";
}

export function isEmptyGroup(node) {
  const role = humanRole(node?.role);
  if (!COLLAPSED_ROLES.has(role)) return false;
  return blank(node.name) && blank(node.value) && blank(node.description) && blank(node.help) && blank(node.identifier) && blank(node.url);
}

export function assignStableIds(snapshot, previous) {
  const annotated = annotate((snapshot.nodes ?? []).map((node) => ({
    ...node,
    driverIndex: node.driverIndex ?? node.index,
  })));
  let nextId = 0;
  const priorByKey = new Map();
  const priorByPlace = new Map();
  const priorByIdentifier = new Map();
  const priorBySignature = new Map();
  if (previous?.nodes) {
    for (const node of previous.nodes) {
      if (node.key) priorByKey.set(node.key, node.index);
      const place = `${node.driverIndex}/${node.role}/${node.name}`;
      if (node.driverIndex != null && !priorByPlace.has(place)) priorByPlace.set(place, node.index);
      if (node.identifier) {
        const idKey = `${node.role}\0${node.identifier}`;
        if (priorByIdentifier.has(idKey)) priorByIdentifier.set(idKey, null);
        else priorByIdentifier.set(idKey, node.index);
      }
      const signature = `${node.role}\0${node.name ?? ""}\0${node.identifier ?? ""}`;
      if (priorBySignature.has(signature)) priorBySignature.set(signature, null);
      else priorBySignature.set(signature, node.index);
      if (Number.isInteger(node.index)) nextId = Math.max(nextId, node.index + 1);
    }
  }
  const signatureCount = new Map();
  for (const node of annotated) {
    const signature = `${node.role}\0${node.name ?? ""}\0${node.identifier ?? ""}`;
    signatureCount.set(signature, (signatureCount.get(signature) ?? 0) + 1);
  }
  const used = new Set();
  const nodes = annotated.map((node, ordinal) => {
    let index = ordinal;
    if (previous) {
      const place = `${node.driverIndex}/${node.role}/${node.name}`;
      const signature = `${node.role}\0${node.name ?? ""}\0${node.identifier ?? ""}`;
      const keyed = priorByKey.get(node.key);
      const placed = priorByPlace.get(place);
      const identified = node.identifier ? priorByIdentifier.get(`${node.role}\0${node.identifier}`) : undefined;
      const signed = signatureCount.get(signature) === 1 ? priorBySignature.get(signature) : undefined;
      if (Number.isInteger(identified) && !used.has(identified)) index = identified;
      else if (Number.isInteger(keyed) && !used.has(keyed)) index = keyed;
      else if (Number.isInteger(signed) && !used.has(signed)) index = signed;
      else if (Number.isInteger(placed) && !used.has(placed)) index = placed;
      else {
        index = nextId;
        nextId += 1;
      }
    }
    used.add(index);
    return { ...node, index };
  });
  const focused = nodes.find((node) => node.driverIndex === snapshot.focusedIndex);
  return {
    ...snapshot,
    nodes,
    focusedIndex: focused ? focused.index : null,
  };
}

function windowTitle(snapshot) {
  if (snapshot.windowTitle) return snapshot.windowTitle;
  const found = (snapshot.nodes ?? []).find((node) => humanRole(node.role) === "standard window");
  return found?.name ?? "";
}

function appLabel(snapshot) {
  return snapshot.appName || snapshot.app || "";
}

function childrenOf(nodes, parent) {
  const id = parent.driverIndex ?? parent.index;
  return nodes.filter((node) => node.parentIndex === id);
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

function contentRank(node, nodes, frame) {
  const role = humanRole(node.role);
  const name = String(node.name ?? "").toLowerCase();
  const visible = onScreenNode(node, frame) ? 0 : 20;
  let rank = 3;
  if (role.includes("toolbar") || role === "heading") rank = 0;
  else if (role === "text" || role === "text entry area" || role === "text field") rank = 1;
  else if (role.includes("landmark main") || name === "main" || name === "article" || role === "html content") rank = 1;
  else if (linkHeavy(node, nodes) || role === "link" || role === "table") rank = 8;
  else if (role.includes("navigation") || role === "menu bar" || name.includes("table of contents") || name === "navigation") rank = 9;
  return rank + visible;
}

function orderedChildren(nodes, parent, frame) {
  return childrenOf(nodes, parent)
    .sort((a, b) => contentRank(a, nodes, frame) - contentRank(b, nodes, frame) || (a.driverIndex ?? a.index) - (b.driverIndex ?? b.index));
}

const QUIET_ACTIONS = new Set(["press", "show menu", "scroll to visible"]);

function roots(nodes) {
  return nodes.filter((node) => node.parentIndex == null);
}

function formatLine(node, depth, showBounds) {
  const pad = "\t".repeat(depth);
  const flags = [];
  const states = node.states ?? [];
  if (states.includes("disabled")) flags.push("disabled");
  if (states.includes("settable") || states.includes("editable")) flags.push("settable");
  if (states.includes("selectable")) flags.push("selectable");
  if (states.includes("expanded")) flags.push("expanded");
  const flagText = flags.length ? ` (${flags.join(", ")})` : "";
  const name = node.name ? ` ${JSON.stringify(node.name)}` : "";
  const extras = [];
  if (!blank(node.description) && node.description !== node.name) extras.push(`Description: ${node.description}`);
  if (!blank(node.identifier)) extras.push(`ID: ${node.identifier}`);
  if (!blank(node.help)) extras.push(`Help: ${node.help}`);
  if (!blank(node.url)) extras.push(`URL: ${node.url}`);
  if (!blank(node.value)) extras.push(`Value: ${JSON.stringify(node.value)}`);
  const actions = (node.actions ?? []).map(cleanActionName).filter((name) => name && !QUIET_ACTIONS.has(name));
  if (actions.length) extras.push(`Secondary Actions: ${actions.join(", ")}`);
  const bounds = showBounds && node.bounds
    ? ` bounds=${node.bounds.x},${node.bounds.y},${node.bounds.width},${node.bounds.height}`
    : "";
  const extraText = extras.length ? ` ${extras.join(", ")}` : "";
  return `${pad}${node.index} ${humanRole(node.role)}${flagText}${name}${extraText}${bounds}`;
}

const TREE_CHAR_BUDGET = 15000;

export function formatTree(snapshot, options = {}) {
  const showBounds = options.showBounds === true;
  const nodes = snapshot.nodes ?? [];
  const header = `Window: ${JSON.stringify(windowTitle(snapshot))}, App: ${appLabel(snapshot)}.`;
  const frame = snapshot.window;
  const collect = (node, depth, into) => {
    if (isEmptyGroup(node)) {
      for (const child of orderedChildren(nodes, node, frame)) collect(child, depth, into);
      return;
    }
    const parent = nodes.find((item) => (item.driverIndex ?? item.index) === node.parentIndex);
    const duplicateText = parent && node.name && node.name === parent.name && humanRole(node.role) === "text";
    if (!duplicateText) into.push(formatLine(node, depth, showBounds));
    for (const child of orderedChildren(nodes, node, frame)) collect(child, depth + 1, into);
  };
  const windowLines = [];
  const menuLines = [];
  for (const node of roots(nodes)) {
    const into = humanRole(node.role) === "menu bar" ? menuLines : windowLines;
    collect(node, 0, into);
  }
  let focus = "The focused UI element is none";
  if (Number.isInteger(snapshot.focusedIndex)) {
    const focused = nodes.find((node) => node.index === snapshot.focusedIndex);
    focus = `The focused UI element is ${snapshot.focusedIndex}${focused ? ` ${humanRole(focused.role)}` : ""}`;
  }
  const tail = ["Selected text:"];
  if (!blank(snapshot.selectedText)) tail.push(String(snapshot.selectedText));
  const budget = options.budget ?? TREE_CHAR_BUDGET;
  const fixed = [header, focus, ...tail];
  let used = fixed.reduce((sum, line) => sum + line.length + 1, 0);
  const keptMenu = [];
  let reserved = 0;
  for (const line of menuLines) {
    if (reserved + line.length + 1 > 3000) break;
    keptMenu.push(line);
    reserved += line.length + 1;
  }
  const bodyLimit = Math.max(used, budget - reserved);
  const body = [];
  let bodyCut = false;
  let truncated = false;
  const push = (line, limit) => {
    if (used + line.length + 1 > limit) {
      truncated = true;
      return false;
    }
    body.push(line);
    used += line.length + 1;
    return true;
  };
  for (const line of windowLines) {
    if (!push(line, bodyLimit)) {
      bodyCut = true;
      break;
    }
  }
  truncated = false;
  for (const line of keptMenu) {
    if (!push(line, budget)) break;
  }
  if (bodyCut || truncated) {
    const note = "…";
    if (body.length && used + note.length + 1 > budget) {
      used -= body[body.length - 1].length + 1;
      body.pop();
    }
    body.push(note);
  }
  return [header, ...body, focus, ...tail].join("\n");
}

function changedFields(prior, node) {
  const fields = ["value", "name", "description", "help", "url", "identifier"];
  const changed = [];
  for (const field of fields) {
    if (String(prior[field] ?? "") !== String(node[field] ?? "")) changed.push(field);
  }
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

export function diffTrees(previous, next, options = {}) {
  if (!previous) return { kind: "full", text: formatTree(next, options) };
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
  const title = windowTitle(next);
  if (!removedVisible.length && !addedVisible.length && !changedVisible.length) {
    return {
      kind: "diff",
      text: `There has been no change in the accessibility tree for Window: ${JSON.stringify(title)}.`,
    };
  }
  const lines = [
    `The following is a diff of the accessibility tree for Window: ${JSON.stringify(title)}, App: ${appLabel(next)}.`,
  ];
  if (removedVisible.length) lines.push(`Removed element IDs: ${idRanges(removedVisible.map((node) => node.index))}`);
  for (const item of changedVisible) {
    const name = item.node.name ? ` ${JSON.stringify(item.node.name)}` : "";
    let line = `~${item.node.index} ${humanRole(item.node.role)}${name}`;
    if (String(item.prior.value ?? "") !== String(item.node.value ?? "")) {
      line += ` Value: ${JSON.stringify(item.prior.value ?? "")} -> ${JSON.stringify(item.node.value ?? "")}`;
    }
    lines.push(line);
  }
  for (const node of addedVisible) lines.push(`+ ${formatLine(node, node.depth ?? 0, options.showBounds === true).trimStart()}`);
  return { kind: "diff", text: lines.join("\n") };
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
