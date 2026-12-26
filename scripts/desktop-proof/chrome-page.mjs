// Compare the entire document returned by AT-SPI, before numbering,
// truncation and pagination. Chrome periodically adds memory use to its
// tab title, which also gives the tab's children new element numbers.
export function chromePage(snapshot) {
  const page = [], tabs = [], ordinals = new Map();
  let focus = null;
  for (const { index, parentIndex, depth, ...node } of snapshot.nodes) {
    const parent = ordinals.get(parentIndex);
    const inPage = node.role === "document web" || parent != null;
    if (inPage) {
      ordinals.set(index, page.length);
      page.push({ ...node, parent: parent ?? null });
    }
    const tab = node.role === "page tab";
    const name = tab ? node.name.replace(/ - Memory usage - [\d.,]+ [KMGT]?B$/, "") : node.name;
    if (tab) tabs.push({ name, selected: node.states.includes("selected") });
    if (snapshot.focusedIndex === index) {
      focus = inPage ? { at: ordinals.get(index) } : { role: node.role, name, value: node.value };
    }
  }
  if (!snapshot.windowRef?.id || !tabs.some((tab) => tab.selected) || !page.some((n) => ["push button", "button"].includes(n.role) && n.name === "Save")) {
    throw new Error("Missing Chrome window, selected tab or fixture form");
  }
  return { window: snapshot.windowRef, title: snapshot.windowTitle, tabs, focus, page };
}
