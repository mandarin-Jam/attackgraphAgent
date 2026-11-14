import { AttackgraphError } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  detectionsToEvents,
  evaluateRules,
  loadRulesetFromYaml,
  parseRuleset,
  RulesConfigSchema,
  renderRuleTitle,
  ruleDedupeKey,
  ruleScanText,
} from "./rules.js";

const CANONICAL_YAML = `
version: 1
rules:
  - id: flag
    description: "CTF flag"
    match: 'POCTF\\{[^}\\s]{4,}\\}'
    flags: ""
    kind: flag
    title: "FLAG: {match}"
    status: success
    dedupe: match
    stop: true
    max_matches: 1

  - id: root-shell
    description: "获得 root shell"
    match: 'uid=0\\(root\\)|root shell'
    kind: root
    title: "root shell"
    status: success
    dedupe: match
    stop: true
`;

function oneRule(overrides: Record<string, unknown> = {}): ReturnType<typeof parseRuleset> {
  return parseRuleset({
    version: 1,
    rules: [{ id: "r1", match: "abc", kind: "hit", ...overrides }],
  });
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof AttackgraphError ? error.code : "not_attackgraph_error";
  }
  return "no_error";
}

describe("loadRulesetFromYaml", () => {
  it("parses the canonical example and applies defaults", () => {
    const ruleset = loadRulesetFromYaml(CANONICAL_YAML);

    expect(ruleset.config.version).toBe(1);
    expect(ruleset.rules).toHaveLength(2);

    const [flag, root] = ruleset.rules;
    expect(flag?.rule).toMatchObject({
      id: "flag",
      kind: "flag",
      title: "FLAG: {match}",
      status: "success",
      dedupe: "match",
      stop: true,
      max_matches: 1,
      flags: "",
    });
    expect(root?.rule).toMatchObject({
      id: "root-shell",
      kind: "root",
      status: "success",
      dedupe: "match",
      stop: true,
      max_matches: 1,
      title: "root shell",
    });
  });

  it("accepts and ignores the legacy lane field", () => {
    const ruleset = oneRule({ lane: "recon" });
    expect(ruleset.rules[0]?.rule.lane).toBe("recon");
  });

  it("rejects invalid YAML", () => {
    expect(codeOf(() => loadRulesetFromYaml("version: [1"))).toBe("RULE_CONFIG_ERROR");
  });

  it("rejects a version other than 1", () => {
    expect(codeOf(() => loadRulesetFromYaml("version: 2\nrules: []\n"))).toBe("RULE_CONFIG_ERROR");
  });

  it("rejects files larger than 64 KB", () => {
    const text = `version: 1\nrules: []\n# ${"x".repeat(64 * 1024)}\n`;
    expect(codeOf(() => loadRulesetFromYaml(text))).toBe("RULE_CONFIG_ERROR");
  });

  it("rejects more than 50 rules", () => {
    const rules = Array.from({ length: 51 }, (_value, index) => ({
      id: `r${index}`,
      match: "x",
      kind: "hit",
    }));
    expect(codeOf(() => parseRuleset({ version: 1, rules }))).toBe("RULE_CONFIG_ERROR");
  });

  it("rejects duplicate rule ids", () => {
    const rules = [
      { id: "dup", match: "a", kind: "hit" },
      { id: "dup", match: "b", kind: "hit" },
    ];
    expect(codeOf(() => parseRuleset({ version: 1, rules }))).toBe("RULE_CONFIG_ERROR");
  });

  it("rejects an uncompilable regex", () => {
    expect(codeOf(() => oneRule({ match: "(" }))).toBe("RULE_CONFIG_ERROR");
  });

  it("rejects unsupported regex flags", () => {
    expect(codeOf(() => oneRule({ flags: "g" }))).toBe("RULE_CONFIG_ERROR");
    expect(codeOf(() => oneRule({ flags: "u" }))).toBe("RULE_CONFIG_ERROR");
  });

  it("rejects unknown template placeholders", () => {
    expect(codeOf(() => oneRule({ title: "{nope}" }))).toBe("RULE_CONFIG_ERROR");
    expect(codeOf(() => oneRule({ title: "{g0}" }))).toBe("RULE_CONFIG_ERROR");
  });

  it("rejects unbalanced braces in templates", () => {
    expect(codeOf(() => oneRule({ title: "{match" }))).toBe("RULE_CONFIG_ERROR");
    expect(codeOf(() => oneRule({ title: "match}" }))).toBe("RULE_CONFIG_ERROR");
  });

  it("rejects out-of-range max_matches", () => {
    expect(codeOf(() => oneRule({ max_matches: 0 }))).toBe("RULE_CONFIG_ERROR");
    expect(codeOf(() => oneRule({ max_matches: 11 }))).toBe("RULE_CONFIG_ERROR");
  });

  it("rejects unknown fields", () => {
    expect(codeOf(() => oneRule({ enabled: false }))).toBe("RULE_CONFIG_ERROR");
  });

  it("exposes a schema that matches the parser", () => {
    expect(RulesConfigSchema.safeParse({ version: 1, rules: [] }).success).toBe(true);
  });
});

describe("renderRuleTitle", () => {
  const baseContext = {
    match: "full",
    kind: "flag",
    ruleId: "r1",
    groups: ["g-one", "g-two"],
    namedGroups: { user: "alice" },
  };

  it("substitutes every supported placeholder", () => {
    expect(
      renderRuleTitle("{match}|{g1}|{g2}|{g:user}|{kind}|{rule}|{lane}|{node}", {
        ...baseContext,
        nodeId: "N7",
      }),
    ).toBe("full|g-one|g-two|alice|flag|r1|-|N7");
  });

  it("renders {node} as observation when there is no trigger node", () => {
    expect(renderRuleTitle("{node}", baseContext)).toBe("observation");
  });

  it("renders missing capture groups as empty strings", () => {
    expect(renderRuleTitle("{g3}|{g:missing}", baseContext)).toBe("|");
  });

  it("caps rendered titles at 2000 characters", () => {
    expect(renderRuleTitle("{match}", { ...baseContext, match: "a".repeat(3000) })).toHaveLength(
      2000,
    );
  });
});

describe("ruleScanText", () => {
  it("joins the title and lines with newlines", () => {
    expect(ruleScanText("title", ["a", "b"])).toBe("title\na\nb");
    expect(ruleScanText("title", [])).toBe("title");
  });
});

describe("evaluateRules", () => {
  it("detects a flag with the default title template", () => {
    const ruleset = parseRuleset({
      version: 1,
      rules: [{ id: "flag", match: "POCTF\\{[^}]+\\}", kind: "flag" }],
    });

    const detections = evaluateRules(ruleset, { text: "got POCTF{abc}", nodeId: "N1" });

    expect(detections).toEqual([
      {
        ruleId: "flag",
        kind: "flag",
        status: "success",
        title: "flag: POCTF{abc}",
        match: "POCTF{abc}",
        dedupeKey: ruleDedupeKey("flag", "POCTF{abc}"),
      },
    ]);
  });

  it("respects the case-insensitive flag", () => {
    const ruleset = oneRule({ match: "root shell", flags: "i" });
    expect(evaluateRules(ruleset, { text: "ROOT SHELL" })).toHaveLength(1);
  });

  it("captures numbered and named groups into the title", () => {
    const ruleset = oneRule({
      match: "uid=(\\d+) user=(?<user>[a-z]+)",
      title: "uid {g1} {g:user}",
    });
    const [detection] = evaluateRules(ruleset, { text: "uid=0 user=alice" });
    expect(detection?.title).toBe("uid 0 alice");
  });

  it("emits up to max_matches non-overlapping matches", () => {
    const ruleset = oneRule({ match: "POCTF\\{[^}]+\\}", max_matches: 2 });
    const detections = evaluateRules(ruleset, { text: "POCTF{a} POCTF{b} POCTF{c}" });
    expect(detections.map((detection) => detection.match)).toEqual(["POCTF{a}", "POCTF{b}"]);
  });

  it("stops after a matching rule by default", () => {
    const ruleset = parseRuleset({
      version: 1,
      rules: [
        { id: "first", match: "abc", kind: "one" },
        { id: "second", match: "abc", kind: "two" },
      ],
    });
    expect(evaluateRules(ruleset, { text: "abc" }).map((d) => d.ruleId)).toEqual(["first"]);
  });

  it("continues to later rules when stop is false", () => {
    const ruleset = parseRuleset({
      version: 1,
      rules: [
        { id: "first", match: "abc", kind: "one", stop: false },
        { id: "second", match: "abc", kind: "two" },
      ],
    });
    expect(evaluateRules(ruleset, { text: "abc" }).map((d) => d.ruleId)).toEqual([
      "first",
      "second",
    ]);
  });

  it("still stops when the matching rule produced only deduplicated matches", () => {
    const ruleset = parseRuleset({
      version: 1,
      rules: [
        { id: "first", match: "abc", kind: "one" },
        { id: "second", match: "abc", kind: "two" },
      ],
    });
    const detections = evaluateRules(
      ruleset,
      { text: "abc" },
      {
        existingDedupeKeys: new Set([ruleDedupeKey("one", "abc")]),
      },
    );
    expect(detections).toEqual([]);
  });

  it("deduplicates the same kind+match within one scan", () => {
    const ruleset = parseRuleset({
      version: 1,
      rules: [
        { id: "first", match: "abc", kind: "one", stop: false },
        { id: "second", match: "abc", kind: "one", stop: false },
      ],
    });
    expect(evaluateRules(ruleset, { text: "abc" })).toHaveLength(1);
  });

  it("deduplicates against existing keys", () => {
    const ruleset = oneRule({ match: "abc", kind: "hit" });
    expect(
      evaluateRules(
        ruleset,
        { text: "abc" },
        {
          existingDedupeKeys: new Set(["hit:abc"]),
        },
      ),
    ).toEqual([]);
  });

  it("honours dedupe: none", () => {
    const ruleset = oneRule({ match: "abc", kind: "hit", dedupe: "none", max_matches: 2 });
    const detections = evaluateRules(
      ruleset,
      { text: "abc abc" },
      {
        existingDedupeKeys: new Set(["hit:abc"]),
      },
    );
    expect(detections).toHaveLength(2);
  });

  it("truncates scan text to 4 KB", () => {
    const ruleset = oneRule({ match: "POCTF\\{[^}]+\\}", max_matches: 10 });
    const text = `${"x".repeat(4096)}POCTF{late}`;
    expect(evaluateRules(ruleset, { text })).toEqual([]);
  });

  it("guards against zero-length matches", () => {
    const ruleset = oneRule({ match: "a*", max_matches: 3, dedupe: "none" });
    expect(evaluateRules(ruleset, { text: "bbb" })).toHaveLength(3);
  });

  it("passes the trigger node id to the {node} placeholder", () => {
    const ruleset = oneRule({ match: "abc", title: "{node}" });
    expect(evaluateRules(ruleset, { text: "abc", nodeId: "N9" })[0]?.title).toBe("N9");
  });
});

describe("detectionsToEvents", () => {
  const detection = (kind: string, match: string, ruleId = "r1") => ({
    ruleId,
    kind,
    status: "success" as const,
    title: `${kind}: ${match}`,
    match,
    dedupeKey: ruleDedupeKey(kind, match),
  });

  it("emits milestone.add and edge.add pairs for a trigger node", () => {
    const events = detectionsToEvents([detection("flag", "POCTF{a}"), detection("root", "uid=0")], {
      triggerNodeId: "N1",
      existingNodeIds: new Set(["N1"]),
    });

    expect(events).toEqual([
      {
        op: "milestone.add",
        data: {
          title: "flag: POCTF{a}",
          status: "success",
          significance: { kind: "flag", value: "POCTF{a}", rule_id: "r1" },
        },
      },
      { op: "edge.add", data: { from: "N1", to: "FLAG", kind: "success" } },
      {
        op: "milestone.add",
        data: {
          title: "root: uid=0",
          status: "success",
          significance: { kind: "root", value: "uid=0", rule_id: "r1" },
        },
      },
      { op: "edge.add", data: { from: "N1", to: "MS1", kind: "success" } },
    ]);
  });

  it("omits edges when observing", () => {
    const events = detectionsToEvents([detection("flag", "POCTF{a}")], {
      existingNodeIds: new Set(),
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.op).toBe("milestone.add");
  });

  it("skips milestone ids that already exist", () => {
    const events = detectionsToEvents(
      [detection("flag", "a"), detection("flag", "b"), detection("root", "c")],
      { triggerNodeId: "N1", existingNodeIds: new Set(["N1", "FLAG", "MS1"]) },
    );

    const ids = events.flatMap((event) => {
      if (event.op !== "edge.add") return [];
      const data = event.data as { to: string };
      return [data.to];
    });
    expect(ids).toEqual(["FLAG2", "FLAG3", "MS2"]);
  });
});
