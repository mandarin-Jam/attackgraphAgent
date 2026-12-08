import { AttackgraphError } from "@attackgraph/shared";
import { compareBySeverity, scoreVulnerability } from "./cvss.js";
import { findDuplicate } from "./dedupe.js";
import {
  parseVulnerabilityDraft,
  type Severity,
  slugifyVulnerabilityId,
  type Vulnerability,
  type VulnerabilityDraft,
} from "./vulnerability.js";

/**
 * AGT-7: in-memory report collection used by the report tools. Ids, timestamps,
 * CVSS score, and severity are assigned here; the model only supplies the draft.
 */

export interface CreateReportResult {
  report: Vulnerability;
  /** True when an equivalent finding already existed and was returned instead. */
  duplicate: boolean;
}

export interface ReportFilter {
  severity?: Severity | readonly Severity[];
  /** Case-insensitive CWE match. */
  cwe?: string;
  limit?: number;
}

export interface ReportStore {
  create(input: unknown): CreateReportResult;
  list(filter?: ReportFilter): Vulnerability[];
  get(id: string): Vulnerability | undefined;
}

export interface ReportBookOptions {
  now?: () => Date;
  /** Called after a new report is stored; duplicates are not emitted. */
  onCreated?: (report: Vulnerability) => void;
}

const MAX_ID_LENGTH = 128;

export class ReportBook implements ReportStore {
  private readonly reports = new Map<string, Vulnerability>();
  private readonly now: () => Date;
  private readonly onCreated: ((report: Vulnerability) => void) | undefined;

  constructor(initial: readonly Vulnerability[] = [], options: ReportBookOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.onCreated = options.onCreated;
    for (const report of initial) {
      if (this.reports.has(report.id)) {
        throw new AttackgraphError("CONFLICT", `漏洞 id 重复: ${report.id}`, { id: report.id });
      }
      this.reports.set(report.id, report);
    }
  }

  create(input: unknown): CreateReportResult {
    const draft = parseVulnerabilityDraft(input);
    const createdAt = this.now().toISOString();
    const candidateId = slugifyVulnerabilityId(draft.title, MAX_ID_LENGTH - 8);
    const scored = scoreVulnerability(this.build(draft, candidateId, createdAt));

    const existing = findDuplicate(scored, [...this.reports.values()]);
    if (existing !== undefined) {
      return { report: existing, duplicate: true };
    }

    if (this.reports.has(scored.id)) {
      scored.id = this.nextAvailableId(scored.id);
    }
    this.reports.set(scored.id, scored);
    this.onCreated?.(scored);
    return { report: scored, duplicate: false };
  }

  list(filter: ReportFilter = {}): Vulnerability[] {
    const severities = normalizeSeverities(filter.severity);
    const cwe = filter.cwe?.trim().toUpperCase();
    const limit = filter.limit;

    let reports = [...this.reports.values()].sort(compareBySeverity);
    if (severities !== undefined) {
      reports = reports.filter((report) => severities.has(report.severity));
    }
    if (cwe !== undefined && cwe.length > 0) {
      reports = reports.filter((report) => report.cwe?.toUpperCase() === cwe);
    }
    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new AttackgraphError("VALIDATION_ERROR", "limit 必须为正整数", { limit });
      }
      reports = reports.slice(0, limit);
    }
    return reports;
  }

  get(id: string): Vulnerability | undefined {
    return this.reports.get(id);
  }

  all(): Vulnerability[] {
    return [...this.reports.values()];
  }

  /** The draft's severity is a placeholder; `scoreVulnerability` replaces it. */
  private build(draft: VulnerabilityDraft, id: string, createdAt: string): Vulnerability {
    return {
      ...draft,
      id,
      severity: "info",
      created_at: createdAt,
    };
  }

  private nextAvailableId(stem: string): string {
    for (let index = 2; index <= 99; index += 1) {
      const suffix = `-${index}`;
      const id = `${stem.slice(0, MAX_ID_LENGTH - suffix.length)}${suffix}`;
      if (!this.reports.has(id)) return id;
    }
    throw new AttackgraphError("CONFLICT", `无法为 ${stem} 分配唯一漏洞 id`, { stem });
  }
}

function normalizeSeverities(
  value: Severity | readonly Severity[] | undefined,
): Set<Severity> | undefined {
  if (value === undefined) return undefined;
  return new Set(Array.isArray(value) ? value : [value as Severity]);
}
