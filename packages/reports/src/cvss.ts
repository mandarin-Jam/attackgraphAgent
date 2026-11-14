import { AttackgraphError } from "@attackgraph/shared";
import {
  type CvssBreakdown,
  type Severity,
  type Vulnerability,
  VulnerabilitySchema,
} from "./vulnerability.js";

/**
 * RPT-3: CVSS v3.1 base score from the eight breakdown metrics
 * (https://www.first.org/cvss/v3-1/specification-document).
 */

const ATTACK_VECTOR: Record<CvssBreakdown["attack_vector"], number> = {
  N: 0.85,
  A: 0.62,
  L: 0.55,
  P: 0.2,
};

const ATTACK_COMPLEXITY: Record<CvssBreakdown["attack_complexity"], number> = {
  L: 0.77,
  H: 0.44,
};

const USER_INTERACTION: Record<CvssBreakdown["user_interaction"], number> = {
  N: 0.85,
  R: 0.62,
};

const CIA: Record<"H" | "L" | "N", number> = { H: 0.56, L: 0.22, N: 0 };

function privilegesRequired(
  level: CvssBreakdown["privileges_required"],
  scope: CvssBreakdown["scope"],
): number {
  if (level === "N") return 0.85;
  if (level === "L") return scope === "C" ? 0.68 : 0.62;
  return scope === "C" ? 0.5 : 0.27;
}

/** FIRST reference `roundUp`: one decimal place, always upward. */
export function roundUp(input: number): number {
  const scaled = Math.round(input * 100_000);
  if (scaled % 10_000 === 0) return scaled / 100_000;
  return (Math.floor(scaled / 10_000) + 1) / 10;
}

export function calculateCvssScore(breakdown: CvssBreakdown): number {
  const iss =
    1 -
    (1 - CIA[breakdown.confidentiality]) *
      (1 - CIA[breakdown.integrity]) *
      (1 - CIA[breakdown.availability]);

  const impact =
    breakdown.scope === "U" ? 6.42 * iss : 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15;

  const exploitability =
    8.22 *
    ATTACK_VECTOR[breakdown.attack_vector] *
    ATTACK_COMPLEXITY[breakdown.attack_complexity] *
    privilegesRequired(breakdown.privileges_required, breakdown.scope) *
    USER_INTERACTION[breakdown.user_interaction];

  if (impact <= 0) return 0;
  const raw = breakdown.scope === "U" ? impact + exploitability : 1.08 * (impact + exploitability);
  return roundUp(Math.min(raw, 10));
}

/** CVSS v3.1 qualitative rating; score 0 maps to `info`. */
export function severityFromScore(score: number): Severity {
  if (!Number.isFinite(score) || score < 0 || score > 10) {
    throw new AttackgraphError("VALIDATION_ERROR", `CVSS 分数必须在 0 到 10 之间: ${score}`, {
      score,
    });
  }
  if (score === 0) return "info";
  if (score < 4) return "low";
  if (score < 7) return "medium";
  if (score < 9) return "high";
  return "critical";
}

export interface CvssAssessment {
  score: number;
  severity: Severity;
}

/** Compute both outputs: the score is derived, never supplied by the model. */
export function assessCvss(breakdown: CvssBreakdown): CvssAssessment {
  const score = calculateCvssScore(breakdown);
  return { score, severity: severityFromScore(score) };
}

/**
 * Return a copy of the report with `cvss_score` and `severity` replaced by the
 * derived values. This is the only supported way to score a report.
 */
export function scoreVulnerability(report: Vulnerability): Vulnerability {
  const assessment = assessCvss(report.cvss_breakdown);
  return VulnerabilitySchema.parse({
    ...report,
    cvss_score: assessment.score,
    severity: assessment.severity,
  });
}

/** Reject reports whose free-form `severity` disagrees with the breakdown. */
export function assertSeverityConsistent(report: Vulnerability): void {
  const assessment = assessCvss(report.cvss_breakdown);
  if (report.severity !== assessment.severity) {
    throw new AttackgraphError(
      "VALIDATION_ERROR",
      `severity ${report.severity} 与 CVSS 派生严重度 ${assessment.severity}（${assessment.score}）不一致`,
      { severity: report.severity, derived: assessment.severity, score: assessment.score },
    );
  }
  if (report.cvss_score !== undefined && report.cvss_score !== assessment.score) {
    throw new AttackgraphError(
      "VALIDATION_ERROR",
      `cvss_score ${report.cvss_score} 与八项指标计算结果 ${assessment.score} 不一致`,
      { cvssScore: report.cvss_score, derived: assessment.score },
    );
  }
}

/** Chart order for lists and UI; `info` sorts last. */
export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

export function compareBySeverity(a: Vulnerability, b: Vulnerability): number {
  const bySeverity = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
  if (bySeverity !== 0) return bySeverity;
  const byScore = (b.cvss_score ?? 0) - (a.cvss_score ?? 0);
  if (byScore !== 0) return byScore;
  return a.id.localeCompare(b.id);
}
