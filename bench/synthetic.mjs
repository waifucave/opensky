// Synthetic accessibility trees with the helper's full node key set, for the benchmarks.

const ROLES = ["AXGroup", "AXButton", "AXStaticText", "AXTextField", "AXRow", "AXCell", "AXImage", "AXCheckBox", "AXLink", "AXScrollArea"];

/** A tree with the helper's full key set (SkyDriver.swift buildTree `nodes.append`). */
export function syntheticSnapshot(count, { seed = 1, changed = 0 } = {}) {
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
      subrole: "",
      roleDescription: role.replace(/^AX/, "").toLowerCase(),
      orientation: "",
      url: "",
      value: extra.value ?? null,
      rich: false,
      details: "",
      bounds: { x: Math.floor(rand() * 1800), y: Math.floor(rand() * 1000), width: 20 + Math.floor(rand() * 300), height: 16 + Math.floor(rand() * 40) },
      actions: role === "AXButton" || role === "AXRow" ? ["AXPress", "AXShowMenu"] : [],
      states: role === "AXRow" ? ["selectable"] : [],
      depth,
      parentIndex,
    });
    return index;
  };
  push("AXWindow", 0, null, { name: "Synthetic", identifier: "main" });
  const parents = [{ index: 0, depth: 0 }];
  while (nodes.length < count) {
    const parent = parents[Math.floor(rand() * parents.length)];
    if (parent.depth >= 12) continue;
    const role = ROLES[Math.floor(rand() * ROLES.length)];
    const label = `${role.slice(2)} ${nodes.length}`;
    const value = role === "AXTextField" || role === "AXStaticText"
      ? `text ${nodes.length}${editRand() < changed ? " (edited)" : ""}`
      : null;
    const index = push(role, parent.depth + 1, parent.index, { name: role === "AXStaticText" ? "" : label, value, description: role === "AXImage" ? `image ${nodes.length}` : "" });
    if (role === "AXGroup" || role === "AXScrollArea" || role === "AXRow") parents.push({ index, depth: parent.depth + 1 });
  }
  return {
    app: "com.example.Synthetic",
    appName: "Synthetic",
    windowTitle: "Synthetic",
    pid: 4242,
    focusedIndex: 3,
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
