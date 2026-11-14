import type { Vulnerability } from "./vulnerability.js";

/**
 * RPT-3: duplicate detection. Two reports describe the same finding when their
 * normalized target, method, endpoint and vulnerability identity (CWE, or the
 * normalized title when no CWE is given) all match.
 */

export interface DuplicateMatch {
  /** Id of the dropped report. */
  id: string;
  /** Id of the report kept in the result. */
  duplicateOf: string;
}

export interface DedupeResult {
  unique: Vulnerability[];
  duplicates: DuplicateMatch[];
}

function normalize(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

function normalizeTarget(target: string): string {
  return normalize(target).replace(/\/+$/, "");
}

function normalizeEndpoint(endpoint: string | undefined): string {
  if (endpoint === undefined || endpoint.trim().length === 0) return "";
  const withoutFragment = normalize(endpoint).replace(/#.*$/, "");
  const withoutTrailingSlash = withoutFragment.replace(/\/+$/, "");
  return withoutTrailingSlash.length === 0 ? "/" : withoutTrailingSlash;
}

/** Title fallback that keeps non-ASCII text, unlike the filename slug. */
function normalizeTitle(title: string): string {
  return normalize(title).replace(/[\s\-_/.,:;!?'"()[\]{}]+/g, "");
}

export function vulnerabilityFingerprint(report: Vulnerability): string {
  const identity =
    report.cwe !== undefined ? report.cwe.toUpperCase() : `title:${normalizeTitle(report.title)}`;
  return [
    normalizeTarget(report.target),
    report.method?.toUpperCase() ?? "",
    normalizeEndpoint(report.endpoint),
    identity,
  ].join("|");
}

/** First existing report that the candidate duplicates, if any. */
export function findDuplicate(
  candidate: Vulnerability,
  existing: readonly Vulnerability[],
): Vulnerability | undefined {
  const fingerprint = vulnerabilityFingerprint(candidate);
  return existing.find((report) => vulnerabilityFingerprint(report) === fingerprint);
}

/**
 * Keep the first report for each fingerprint. Order is preserved so output is
 * deterministic for the same input list.
 */
export function deduplicateVulnerabilities(reports: readonly Vulnerability[]): DedupeResult {
  const unique: Vulnerability[] = [];
  const duplicates: DuplicateMatch[] = [];
  const seen = new Map<string, Vulnerability>();

  for (const report of reports) {
    const fingerprint = vulnerabilityFingerprint(report);
    const original = seen.get(fingerprint);
    if (original !== undefined) {
      duplicates.push({ id: report.id, duplicateOf: original.id });
      continue;
    }
    seen.set(fingerprint, report);
    unique.push(report);
  }

  return { unique, duplicates };
}
