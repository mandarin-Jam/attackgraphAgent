import type { NodeType } from "@attackgraph/shared";

/** One-letter prefix per node type; ids are `<prefix><created-count>`. */
export const NODE_ID_PREFIX: Readonly<Record<NodeType, string>> = Object.freeze({
  intent: "I",
  suspicion: "S",
  action: "A",
  verification: "V",
  fact: "F",
  milestone: "M",
  communication: "C",
});

/**
 * Next id for a node type: abbreviate the type and append the next count,
 * e.g. I1, I2, A1 ... Explicit ids already present are counted so loaded logs
 * cannot collide.
 */
export function nextNodeId(used: ReadonlySet<string>, type: NodeType = "intent"): string {
  const prefix = NODE_ID_PREFIX[type];
  const pattern = new RegExp(`^${prefix}(\\d+)$`);
  let max = 0;
  for (const id of used) {
    const match = pattern.exec(id);
    if (match === null) continue;
    max = Math.max(max, Number(match[1]));
  }
  return `${prefix}${max + 1}`;
}
