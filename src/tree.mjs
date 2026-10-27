function annotate(nodes) {
  const annotated = [];
  const counts = new Map();
  for (const node of nodes) {
    const parent = node.parentIndex == null ? null : annotated[node.parentIndex];
    const parentKey = parent?.key ?? "";
    const bucket = `${parentKey}/${node.role}:${node.name}`;
    const siblingOrdinal = counts.get(bucket) ?? 0;
    counts.set(bucket, siblingOrdinal + 1);
    annotated.push({
      ...node,
      parentKey,
      siblingOrdinal,
      key: `${parentKey}/${node.role}:${node.name}#${siblingOrdinal}`,
    });
  }
  return annotated;
}

export function formatTree(snapshot) {
  const lines = [
    `accessibility-tree app=${JSON.stringify(snapshot.app)} pid=${snapshot.pid ?? ""}`,
  ];
  for (const node of snapshot.nodes) {
    const pad = "  ".repeat(node.depth ?? 0);
    const value = node.value == null ? "" : ` value=${JSON.stringify(node.value)}`;
    const bounds = node.bounds
      ? ` bounds=${node.bounds.x},${node.bounds.y},${node.bounds.width},${node.bounds.height}`
      : "";
    const actions = node.actions?.length ? ` actions=${node.actions.join(",")}` : "";
    lines.push(`${pad}[${node.index}] ${node.role} ${JSON.stringify(node.name ?? "")}${value}${bounds}${actions}`);
  }
  return lines.join("\n");
}

export function diffTrees(previous, next) {
  if (!previous) return { kind: "full", text: formatTree(next) };
  const oldNodes = annotate(previous.nodes);
  const newNodes = annotate(next.nodes);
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
    const valueChanged = (prior.value ?? "") !== (node.value ?? "");
    const actionsChanged = (prior.actions ?? []).join("|") !== (node.actions ?? []).join("|");
    const boundsChanged = JSON.stringify(prior.bounds) !== JSON.stringify(node.bounds);
    if (valueChanged || actionsChanged || boundsChanged) {
      changed.push({ prior, node, valueChanged });
    }
  }
  if (!removed.length && !added.length && !changed.length) {
    return { kind: "diff", text: "accessibility-diff\nunchanged" };
  }
  const lines = ["accessibility-diff"];
  if (removed.length) {
    lines.push("removed:");
    for (const node of removed) {
      lines.push(`- [${node.index}] ${node.role} ${JSON.stringify(node.name ?? "")}`);
    }
  }
  if (added.length) {
    lines.push("added:");
    for (const node of added) {
      lines.push(`+ [${node.index}] ${node.role} ${JSON.stringify(node.name ?? "")}`);
    }
  }
  if (changed.length) {
    lines.push("changed:");
    for (const item of changed) {
      const from = JSON.stringify(item.prior.value ?? "");
      const to = JSON.stringify(item.node.value ?? "");
      lines.push(`~ [${item.node.index}] ${item.node.role} ${JSON.stringify(item.node.name ?? "")} value ${from} -> ${to}`);
    }
  }
  return { kind: "diff", text: lines.join("\n") };
}

export function findNode(snapshot, index) {
  return snapshot?.nodes?.find((node) => node.index === index) ?? null;
}
