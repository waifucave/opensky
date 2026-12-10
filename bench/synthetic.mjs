// Synthetic accessibility trees with the helper's full node key set, for the benchmarks.

// `mixed: true` adds the roles the renderer rewrites (hosting views, toolbars, scroll bars,
// unlabeled and empty groups, menus, a web area, an edited-title marker) with blank names
// mixed in, so an equality test reaches those paths. The default trees are unchanged.
const MIXED_ROLES = ["AXHostingView", "AXToolbar", "AXScrollBar", "AXGroup", "AXMenuButton", "AXRadioGroup", "AXRadioButton", "AXSplitGroup", "AXWebArea", "AXPopUpButton", "AXTextArea", "AXHeading", "AXValueIndicator", "AXTable"];

const ROLES = ["AXGroup", "AXButton", "AXStaticText", "AXTextField", "AXRow", "AXCell", "AXImage", "AXCheckBox", "AXLink", "AXScrollArea"];

/** A tree with the helper's full key set (SkyDriver.swift buildTree `nodes.append`). */
export function syntheticSnapshot(count, { seed = 1, changed = 0, mixed = false, focused = 3, title = "Synthetic" } = {}) {
  let state = seed;
  // The edit decision has its own sequence, so a changed tree keeps exactly the same shape,
  // ids and bounds, and only about `changed` of its text values differ.
  let editState = seed + 7919;
  const editRand = () => {
    editState = (editState * 1103515245 + 12345) & 0x7fffffff;
    return editState / 0x7fffffff;
  };
  const rand = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  const nodes = [];
  const push = (role, depth, parentIndex, extra = {}) => {
    const index = nodes.length;
    nodes.push({
      index,
      role,
      name: extra.name ?? "",
      description: extra.description ?? "",
      help: "",
      identifier: extra.identifier ?? "",
      subrole: extra.subrole ?? "",
      roleDescription: role.replace(/^AX/, "").toLowerCase(),
      orientation: "",
      url: "",
      value: extra.value ?? null,
      rich: false,
      details: "",
      bounds: { x: Math.floor(rand() * 1800), y: Math.floor(rand() * 1000), width: 20 + Math.floor(rand() * 300), height: 16 + Math.floor(rand() * 40) },
      actions: role === "AXButton" || role === "AXRow" ? ["AXPress", "AXShowMenu"] : [],
      states: extra.states ?? (role === "AXRow" ? ["selectable"] : []),
      depth,
      parentIndex,
    });
    return index;
  };
  push("AXWindow", 0, null, { name: "Synthetic", identifier: "main" });
  const parents = [{ index: 0, depth: 0 }];
  if (mixed) {
    push("AXStaticText", 1, 0, { name: "—", states: ["disabled"] });
    push("AXStaticText", 1, 0, { name: "Synthetic" });
    push("AXButton", 1, 0, { subrole: "AXCloseButton" });
    const bar = push("AXMenuBar", 0, null);
    push("AXMenuBarItem", 1, bar, { name: "Apple" });
    push("AXMenuBarItem", 1, bar, { name: "File" });
  }
  while (nodes.length < count) {
    const parent = parents[Math.floor(rand() * parents.length)];
    if (parent.depth >= 12) continue;
    const pool = mixed && rand() < 0.5 ? MIXED_ROLES : ROLES;
    const role = pool[Math.floor(rand() * pool.length)];
    const blankName = mixed && rand() < 0.4;
    const label = blankName ? "" : `${role.slice(2)} ${nodes.length}`;
    const value = role === "AXTextField" || role === "AXStaticText"
      ? `text ${nodes.length}${editRand() < changed ? " (edited)" : ""}`
      : null;
    const subrole = mixed && role === "AXGroup" && rand() < 0.2 ? "AXHostingView" : "";
    const index = push(role, parent.depth + 1, parent.index, { name: role === "AXStaticText" ? "" : label, value, description: role === "AXImage" ? `image ${nodes.length}` : "", subrole });
    const container = role === "AXGroup" || role === "AXScrollArea" || role === "AXRow"
      || (mixed && ["AXHostingView", "AXToolbar", "AXSplitGroup", "AXWebArea", "AXRadioGroup", "AXTable"].includes(role));
    if (container) parents.push({ index, depth: parent.depth + 1 });
  }
  return {
    app: "com.example.Synthetic",
    appName: "Synthetic",
    windowTitle: title,
    pid: 4242,
    focusedIndex: focused,
    selectedText: "",
    minimized: false,
    parked: false,
    hidden: false,
    frontmost: false,
    main: true,
    window: { screenX: 0, screenY: 25, width: 1920, height: 1055 },
    nodes,
  };
}
