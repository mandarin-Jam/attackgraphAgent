import { AttackgraphError } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  assertSeverityConsistent,
  assessCvss,
  calculateCvssScore,
  compareBySeverity,
  roundUp,
  scoreVulnerability,
  severityFromScore,
} from "./cvss.js";
import type { CvssBreakdown, Vulnerability } from "./vulnerability.js";

function breakdown(overrides: Partial<CvssBreakdown> = {}): CvssBreakdown {
  return {
    attack_vector: "N",
    attack_complexity: "L",
    privileges_required: "N",
    user_interaction: "N",
    scope: "U",
    confidentiality: "H",
    integrity: "H",
    availability: "H",
    ...overrides,
  };
}

describe("calculateCvssScore", () => {
  const vectors: Array<[string, Partial<CvssBreakdown>, number]> = [
    ["AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", {}, 9.8],
    [
      "AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N",
      {
        user_interaction: "R",
        scope: "C",
        confidentiality: "L",
        integrity: "L",
        availability: "N",
      },
      6.1,
    ],
    [
      "AV:N/AC:L/PR:L/UI:N/S:U/C:L/I:N/A:N",
      {
        privileges_required: "L",
        confidentiality: "L",
        integrity: "N",
        availability: "N",
      },
      4.3,
    ],
    [
      "AV:L/AC:H/PR:H/UI:R/S:U/C:N/I:N/A:N",
      {
        attack_vector: "L",
        attack_complexity: "H",
        privileges_required: "H",
        user_interaction: "R",
        confidentiality: "N",
        integrity: "N",
        availability: "N",
      },
      0,
    ],
    [
      "AV:P/AC:H/PR:H/UI:R/S:U/C:L/I:N/A:N",
      {
        attack_vector: "P",
        attack_complexity: "H",
        privileges_required: "H",
        user_interaction: "R",
        confidentiality: "L",
        integrity: "N",
        availability: "N",
      },
      1.6,
    ],
    ["AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H", { scope: "C" }, 10],
  ];

  it.each(vectors)("scores %s as %s", (_vector, overrides, expected) => {
    expect(calculateCvssScore(breakdown(overrides))).toBe(expected);
  });

  it("caps scope-changed scores at 10", () => {
    expect(calculateCvssScore(breakdown({ scope: "C" }))).toBe(10);
  });

  it("rounds up to one decimal", () => {
    expect(roundUp(4.02)).toBe(4.1);
    expect(roundUp(4)).toBe(4);
    expect(roundUp(9.999)).toBe(10);
    expect(roundUp(0)).toBe(0);
  });
});

describe("severity mapping", () => {
  it("maps score bands to qualitative ratings", () => {
    expect(severityFromScore(0)).toBe("info");
    expect(severityFromScore(0.1)).toBe("low");
    expect(severityFromScore(3.9)).toBe("low");
    expect(severityFromScore(4)).toBe("medium");
    expect(severityFromScore(6.9)).toBe("medium");
    expect(severityFromScore(7)).toBe("high");
    expect(severityFromScore(8.9)).toBe("high");
    expect(severityFromScore(9)).toBe("critical");
    expect(severityFromScore(10)).toBe("critical");
  });

  it("rejects out-of-range scores", () => {
    expect(() => severityFromScore(-1)).toThrow(/0 到 10/);
    expect(() => severityFromScore(11)).toThrow(/0 到 10/);
    expect(() => severityFromScore(Number.NaN)).toThrow(/0 到 10/);
  });

  it("assesses score and severity together", () => {
    expect(
      assessCvss(
        breakdown({
          scope: "C",
          confidentiality: "L",
          integrity: "L",
          availability: "N",
          user_interaction: "R",
        }),
      ),
    ).toEqual({
      score: 6.1,
      severity: "medium",
    });
  });
});

function report(overrides: Partial<Vulnerability> = {}): Vulnerability {
  return {
    id: "sql-injection",
    title: "SQL 注入",
    description: "描述",
    impact: "影响",
    target: "https://example.com",
    technical_analysis: "分析",
    poc_description: "PoC",
    poc_script_code: "curl",
    remediation_steps: "修复",
    evidence: "证据",
    assumptions: "",
    counterevidence: "",
    confidence: 0.9,
    severity_change_conditions: "",
    fix_effort: "low",
    cvss_breakdown: breakdown(),
    severity: "high",
    code_locations: [],
    created_at: "2026-11-14T00:00:00.000Z",
    ...overrides,
  };
}

describe("scoreVulnerability", () => {
  it("overrides model-supplied severity with the derived value", () => {
    const scored = scoreVulnerability(report({ severity: "low" }));
    expect(scored.cvss_score).toBe(9.8);
    expect(scored.severity).toBe("critical");
  });
});

describe("assertSeverityConsistent", () => {
  it("accepts reports whose severity matches the breakdown", () => {
    expect(() =>
      assertSeverityConsistent(report({ severity: "critical", cvss_score: 9.8 })),
    ).not.toThrow();
  });

  it("rejects a hand-assigned severity", () => {
    expect(() => assertSeverityConsistent(report({ severity: "high" }))).toThrow(AttackgraphError);
  });

  it("rejects a free-form cvss_score", () => {
    expect(() =>
      assertSeverityConsistent(report({ severity: "critical", cvss_score: 7.5 })),
    ).toThrow(/cvss_score/);
  });
});

describe("compareBySeverity", () => {
  it("sorts critical before info and then by score", () => {
    const reports = [
      report({ id: "info", severity: "info", cvss_score: 0 }),
      report({ id: "low", severity: "low", cvss_score: 3.1 }),
      report({ id: "crit-b", severity: "critical", cvss_score: 9.1 }),
      report({ id: "crit-a", severity: "critical", cvss_score: 9.8 }),
      report({ id: "medium", severity: "medium", cvss_score: 5 }),
    ];
    expect(reports.sort(compareBySeverity).map((entry) => entry.id)).toEqual([
      "crit-a",
      "crit-b",
      "medium",
      "low",
      "info",
    ]);
  });
});
