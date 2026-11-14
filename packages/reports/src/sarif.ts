import { type TaskRunPaths, taskRunPaths, writeTextAtomic } from "./artifacts.js";
import { compareBySeverity } from "./cvss.js";
import type { Severity, Vulnerability } from "./vulnerability.js";

/**
 * RPT-5: SARIF 2.1.0 delivery for code scanning. Findings without code
 * locations still produce results, just without physical locations.
 */

export const SARIF_SCHEMA =
  "https://docs.oasis-open.org/sarif/sarif/v2.1.0/os/schemas/sarif-schema-2.1.0.json";
export const SARIF_VERSION = "2.1.0" as const;
export const SARIF_TOOL_NAME = "AttackGraph";

const SARIF_LEVEL: Readonly<Record<Severity, "error" | "warning" | "note">> = {
  critical: "error",
  high: "error",
  medium: "warning",
  low: "note",
  info: "note",
};

export interface SarifRegion {
  startLine?: number;
  endLine?: number;
  snippet?: { text: string };
}

export interface SarifLocation {
  physicalLocation: {
    artifactLocation: { uri: string };
    region?: SarifRegion;
  };
}

export interface SarifResult {
  ruleId: string;
  ruleIndex: number;
  level: "error" | "warning" | "note";
  message: { text: string };
  locations?: SarifLocation[];
  partialFingerprints: Record<string, string>;
  properties: Record<string, string | number>;
}

export interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  fullDescription: { text: string };
  helpUri?: string;
  properties: Record<string, string | number | string[]>;
}

export interface SarifLog {
  $schema: string;
  version: typeof SARIF_VERSION;
  runs: Array<{
    tool: {
      driver: {
        name: string;
        version: string;
        informationUri?: string;
        rules: SarifRule[];
      };
    };
    results: SarifResult[];
  }>;
}

export interface SarifRenderOptions {
  toolVersion?: string;
  informationUri?: string;
}

/** Encode a filesystem path as a SARIF artifact URI, segment by segment. */
export function toArtifactUri(file: string): string {
  return file
    .replace(/\\/g, "/")
    .split("/")
    .map((segment) => (segment === "" ? "" : encodeURIComponent(segment)))
    .join("/");
}

function ruleIdFor(report: Vulnerability): string {
  return report.cwe !== undefined ? report.cwe.toUpperCase() : report.id;
}

function helpUriFor(report: Vulnerability): string | undefined {
  if (report.cwe !== undefined) {
    const digits = report.cwe.replace(/^CWE-/i, "");
    return `https://cwe.mitre.org/data/definitions/${digits}.html`;
  }
  if (report.cve !== undefined) {
    return `https://www.cve.org/CVERecord?id=${report.cve.toUpperCase()}`;
  }
  return undefined;
}

function buildLocation(report: Vulnerability): SarifLocation[] | undefined {
  if (report.code_locations.length === 0) return undefined;
  return report.code_locations.map((location) => {
    const region: SarifRegion = {};
    if (location.line !== undefined) region.startLine = location.line;
    if (location.end_line !== undefined) region.endLine = location.end_line;
    if (location.snippet !== undefined) region.snippet = { text: location.snippet };
    return {
      physicalLocation: {
        artifactLocation: { uri: toArtifactUri(location.file) },
        ...(Object.keys(region).length === 0 ? {} : { region }),
      },
    };
  });
}

/**
 * Build a complete SARIF log. Rules are deduplicated by rule id; results keep
 * the severity/score ordering used by the other index artifacts.
 */
export function buildSarif(
  reports: readonly Vulnerability[],
  options: SarifRenderOptions = {},
): SarifLog {
  const ordered = [...reports].sort(compareBySeverity);
  const rules: SarifRule[] = [];
  const ruleIndex = new Map<string, number>();

  for (const report of ordered) {
    const id = ruleIdFor(report);
    if (ruleIndex.has(id)) continue;
    const helpUri = helpUriFor(report);
    rules.push({
      id,
      name: report.id,
      shortDescription: { text: report.title },
      fullDescription: { text: report.impact },
      ...(helpUri === undefined ? {} : { helpUri }),
      properties: {
        tags: ["security", report.severity],
        severity: report.severity,
        ...(report.cvss_score === undefined
          ? {}
          : { "security-severity": report.cvss_score.toFixed(1) }),
      },
    });
    ruleIndex.set(id, rules.length - 1);
  }

  const results: SarifResult[] = ordered.map((report) => {
    const ruleId = ruleIdFor(report);
    const locations = buildLocation(report);
    return {
      ruleId,
      ruleIndex: ruleIndex.get(ruleId) ?? 0,
      level: SARIF_LEVEL[report.severity],
      message: { text: `${report.title}：${report.impact}` },
      ...(locations === undefined ? {} : { locations }),
      partialFingerprints: { attackgraphV1: report.id },
      properties: {
        severity: report.severity,
        confidence: report.confidence,
        ...(report.cvss_score === undefined
          ? {}
          : { "security-severity": report.cvss_score.toFixed(1) }),
        target: report.target,
        ...(report.endpoint === undefined ? {} : { endpoint: report.endpoint }),
        ...(report.method === undefined ? {} : { method: report.method }),
        ...(report.cve === undefined ? {} : { cve: report.cve }),
        ...(report.cwe === undefined ? {} : { cwe: report.cwe }),
        fix_effort: report.fix_effort,
      },
    };
  });

  return {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: SARIF_TOOL_NAME,
            version: options.toolVersion ?? "0.0.0",
            ...(options.informationUri === undefined
              ? {}
              : { informationUri: options.informationUri }),
            rules,
          },
        },
        results,
      },
    ],
  };
}

export function renderSarif(
  reports: readonly Vulnerability[],
  options: SarifRenderOptions = {},
): string {
  return `${JSON.stringify(buildSarif(reports, options), null, 2)}\n`;
}

export async function writeSarif(
  runDir: string,
  reports: readonly Vulnerability[],
  options: SarifRenderOptions = {},
): Promise<TaskRunPaths> {
  const paths = taskRunPaths(runDir);
  await writeTextAtomic(paths.sarif, renderSarif(reports, options));
  return paths;
}
