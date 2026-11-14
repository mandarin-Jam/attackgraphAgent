/** `N1`, `N2`, ... skipping ids that already exist. */
export function nextNodeId(used: ReadonlySet<string>): string {
  for (let index = 1; ; index += 1) {
    const candidate = `N${index}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** `U1`, `U2`, ... operator-created annotation ids, skipping existing ids. */
export function nextUserNodeId(used: ReadonlySet<string>): string {
  for (let index = 1; ; index += 1) {
    const candidate = `U${index}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** `FLAG`, `FLAG2`, ... for flags; `MS1`, `MS2`, ... otherwise (DESIGN §9.5). */
export function nextMilestoneNodeId(used: ReadonlySet<string>, kind: string): string {
  if (kind === "flag") {
    if (!used.has("FLAG")) return "FLAG";
    for (let index = 2; ; index += 1) {
      const candidate = `FLAG${index}`;
      if (!used.has(candidate)) return candidate;
    }
  }

  for (let index = 1; ; index += 1) {
    const candidate = `MS${index}`;
    if (!used.has(candidate)) return candidate;
  }
}
