import { z } from "zod";
import { CHAIN_NAME_PATTERN, MAX_REFS, NODE_ID_PATTERN } from "./constants.js";

/** Chain identifier used as the task canvas key (DESIGN §4.2). */
export const ChainNameSchema = z.string().regex(CHAIN_NAME_PATTERN, "invalid chain name");

/** Node identifier, unique within a chain. */
export const NodeIdSchema = z.string().regex(NODE_ID_PATTERN, "invalid node id");

/**
 * A cross-task reference: either `<chain>` or `<chain>/<node>`
 * (DESIGN §4.3). Dangling refs are allowed and marked by the projection.
 */
export const RefSchema = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:\/[^\s/]{1,128})?$/, "invalid ref");

export const RefsSchema = z.array(RefSchema).max(MAX_REFS);

/** Candidate `chain/node` tokens in text; every match is still validated by `RefSchema`. */
const NODE_REF_IN_TEXT =
  /[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\/[^\s/`'"()<>[\]{}，。；：、！？（）「」『』【】《》,;:]+/g;

/** True when `ref` names a specific node (`chain/node`) rather than a whole chain. */
export function refTargetsNode(ref: string): boolean {
  return ref.includes("/");
}

/** Split a ref into its chain and optional node parts. */
export function parseRef(ref: string): { chain: string; node?: string } {
  const slash = ref.indexOf("/");
  if (slash === -1) {
    return { chain: ref };
  }
  return { chain: ref.slice(0, slash), node: ref.slice(slash + 1) };
}

/** Find every `<chain>/<node>` reference in free text, ignoring duplicates. */
export function extractNodeRefs(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(NODE_REF_IN_TEXT)) {
    try {
      const candidate = RefSchema.parse(match[0]);
      if (refTargetsNode(candidate) && !found.includes(candidate)) found.push(candidate);
    } catch {
      // Not a valid ref (oversized, bad chain name); leave it as plain text.
    }
  }
  return found;
}
