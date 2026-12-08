import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  SEVERITY_LEVELS,
  type Severity,
  SeveritySchema,
  type Vulnerability,
} from "@attackgraph/reports";
import type { TaskRecord } from "@attackgraph/shared";

/**
 * Explicit, task-keyed store for vulnerabilities.
 *
 * Task creation writes a `tasks` row; the agent's report tool writes each new
 * finding through `ingestVulnerability`; deleting a task cascades to its
 * findings. Nothing is discovered by scanning run directories.
 */

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    targets_json TEXT NOT NULL,
    run_dir TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS vulnerabilities (
    uid TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
    vuln_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    severity TEXT NOT NULL,
    confidence REAL NOT NULL,
    cvss_score REAL,
    target TEXT NOT NULL,
    endpoint TEXT,
    method TEXT,
    cwe TEXT,
    cve TEXT,
    node_id TEXT,
    created_at TEXT NOT NULL,
    report_json TEXT NOT NULL,
    indexed_at TEXT NOT NULL,
    UNIQUE(task_id, vuln_id)
  );
  CREATE INDEX IF NOT EXISTS vulnerabilities_task ON vulnerabilities(task_id);
  CREATE INDEX IF NOT EXISTS vulnerabilities_severity ON vulnerabilities(severity);

  CREATE VIRTUAL TABLE IF NOT EXISTS vulnerabilities_fts USING fts5(
    uid UNINDEXED,
    title,
    description,
    target,
    endpoint,
    cwe,
    cve
  );
`;

export interface VulnIndexOptions {
  dbPath: string;
  now?: () => Date;
}

export interface VulnQuery {
  /** Free-text match over title, description, target, endpoint, CWE and CVE. */
  q?: string;
  severity?: Severity;
  /** Restrict to one task. */
  taskId?: string;
  limit?: number;
  offset?: number;
}

export interface IndexedVulnerability {
  uid: string;
  taskId: string;
  taskName: string;
  targets: string[];
  vulnerability: Vulnerability;
  indexedAt: string;
}

export interface IndexedTaskSummary {
  taskId: string;
  taskName: string;
  targets: string[];
  vulnerabilityCount: number;
}

export interface VulnListResult {
  total: number;
  items: IndexedVulnerability[];
}

export interface VulnStats {
  total: number;
  bySeverity: Record<Severity, number>;
  tasks: IndexedTaskSummary[];
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

const SEVERITY_ORDER: readonly Severity[] = SEVERITY_LEVELS;

interface VulnerabilityRow {
  uid: string;
  task_id: string;
  task_name: string;
  targets_json: string;
  report_json: string;
  indexed_at: string;
}

/** Stable global key: task ids are globally unique, so they carry identity. */
export function vulnerabilityUid(taskId: string, vulnId: string): string {
  return createHash("sha256").update(`${taskId}\u0000${vulnId}`).digest("hex");
}

function targetsOf(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : [];
  } catch {
    return [];
  }
}

function clampLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(value)));
}

function clampOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

/**
 * Turn user input into a safe FTS5 MATCH expression: each whitespace-separated
 * term is quoted, so operators and punctuation are treated literally.
 */
export function ftsMatchQuery(text: string): string | undefined {
  const terms = text
    .split(/\s+/)
    .map((term) => term.trim())
    .filter((term) => term.length > 0);
  if (terms.length === 0) return undefined;
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" AND ");
}

export class VulnIndex {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: VulnIndexOptions) {
    this.now = options.now ?? (() => new Date());
    mkdirSync(dirname(resolve(options.dbPath)), { recursive: true });
    this.db = new DatabaseSync(options.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.resetLegacySchema();
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  /** Task creation writes the row that vulnerabilities are bound to. */
  createTask(record: TaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO tasks (task_id, name, targets_json, run_dir, created_at, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           name = excluded.name,
           targets_json = excluded.targets_json,
           run_dir = excluded.run_dir,
           created_at = excluded.created_at,
           indexed_at = excluded.indexed_at`,
      )
      .run(
        record.id,
        record.name,
        JSON.stringify(record.targets),
        resolve(record.runDir),
        record.createdAt,
        this.now().toISOString(),
      );
  }

  /** Deleting the task row cascades to every vulnerability it owns. */
  deleteTask(taskId: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "DELETE FROM vulnerabilities_fts WHERE uid IN (SELECT uid FROM vulnerabilities WHERE task_id = ?)",
        )
        .run(taskId);
      this.db.prepare("DELETE FROM tasks WHERE task_id = ?").run(taskId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Persist one finding produced by the agent; repeated ids are updated. */
  ingestVulnerability(taskId: string, report: Vulnerability): void {
    const uid = vulnerabilityUid(taskId, report.id);
    const indexedAt = this.now().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO vulnerabilities
             (uid, task_id, vuln_id, title, description, severity, confidence, cvss_score,
              target, endpoint, method, cwe, cve, node_id, created_at, report_json, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(uid) DO UPDATE SET
             title = excluded.title,
             description = excluded.description,
             severity = excluded.severity,
             confidence = excluded.confidence,
             cvss_score = excluded.cvss_score,
             target = excluded.target,
             endpoint = excluded.endpoint,
             method = excluded.method,
             cwe = excluded.cwe,
             cve = excluded.cve,
             node_id = excluded.node_id,
             created_at = excluded.created_at,
             report_json = excluded.report_json,
             indexed_at = excluded.indexed_at`,
        )
        .run(
          uid,
          taskId,
          report.id,
          report.title,
          report.description,
          report.severity,
          report.confidence,
          report.cvss_score ?? null,
          report.target,
          report.endpoint ?? null,
          report.method ?? null,
          report.cwe ?? null,
          report.cve ?? null,
          report.node_id ?? null,
          report.created_at,
          JSON.stringify(report),
          indexedAt,
        );
      this.db.prepare("DELETE FROM vulnerabilities_fts WHERE uid = ?").run(uid);
      this.db
        .prepare(
          `INSERT INTO vulnerabilities_fts
             (uid, title, description, target, endpoint, cwe, cve)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          uid,
          report.title,
          report.description,
          report.target,
          report.endpoint ?? "",
          report.cwe ?? "",
          report.cve ?? "",
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** All findings already ingested for a task, used to seed the agent. */
  reportsForTask(taskId: string): Vulnerability[] {
    const rows = this.db
      .prepare(
        `SELECT report_json FROM vulnerabilities
          WHERE task_id = ?
          ORDER BY created_at ASC, uid ASC`,
      )
      .all(taskId) as Array<{ report_json: string }>;
    return rows.map((row) => JSON.parse(row.report_json) as Vulnerability);
  }

  list(query: VulnQuery = {}): VulnListResult {
    const limit = clampLimit(query.limit);
    const offset = clampOffset(query.offset);
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (query.severity !== undefined) {
      where.push("v.severity = ?");
      params.push(query.severity);
    }
    if (query.taskId !== undefined) {
      where.push("v.task_id = ?");
      params.push(query.taskId);
    }
    const match = query.q === undefined ? undefined : ftsMatchQuery(query.q);
    if (match !== undefined) {
      where.push(
        "v.uid IN (SELECT uid FROM vulnerabilities_fts WHERE vulnerabilities_fts MATCH ?)",
      );
      params.push(match);
    }

    const clause = where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`;
    const total = (
      this.db
        .prepare(`SELECT COUNT(*) AS count FROM vulnerabilities v ${clause}`)
        .get(...params) as {
        count: number;
      }
    ).count;
    const rows = this.db
      .prepare(
        `SELECT v.uid, v.report_json, v.indexed_at,
                t.task_id, t.name AS task_name, t.targets_json
           FROM vulnerabilities v
           JOIN tasks t ON t.task_id = v.task_id
           ${clause}
          ORDER BY
            CASE v.severity
              WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
              WHEN 'low' THEN 3 ELSE 4 END,
            COALESCE(v.cvss_score, 0) DESC,
            v.created_at DESC,
            v.uid ASC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as VulnerabilityRow[];

    return { total, items: rows.map((row) => this.toIndexed(row)) };
  }

  get(uid: string): IndexedVulnerability | undefined {
    const row = this.db
      .prepare(
        `SELECT v.uid, v.report_json, v.indexed_at,
                t.task_id, t.name AS task_name, t.targets_json
           FROM vulnerabilities v
           JOIN tasks t ON t.task_id = v.task_id
          WHERE v.uid = ?`,
      )
      .get(uid) as unknown as VulnerabilityRow | undefined;
    return row === undefined ? undefined : this.toIndexed(row);
  }

  stats(): VulnStats {
    const bySeverity = Object.fromEntries(
      SEVERITY_ORDER.map((severity) => [severity, 0]),
    ) as Record<Severity, number>;
    const counts = this.db
      .prepare(
        `SELECT severity, COUNT(*) AS count
           FROM vulnerabilities
          GROUP BY severity`,
      )
      .all() as Array<{ severity: string; count: number }>;
    let total = 0;
    for (const row of counts) {
      total += row.count;
      if (SeveritySchema.safeParse(row.severity).success) {
        bySeverity[row.severity as Severity] = row.count;
      }
    }

    const tasks = this.db
      .prepare(
        `SELECT t.task_id, t.name AS task_name, t.targets_json,
                COUNT(v.uid) AS vulnerability_count
           FROM tasks t
           LEFT JOIN vulnerabilities v ON v.task_id = t.task_id
          GROUP BY t.task_id
          ORDER BY t.created_at DESC, t.task_id ASC`,
      )
      .all() as Array<{
      task_id: string;
      task_name: string;
      targets_json: string;
      vulnerability_count: number;
    }>;

    return {
      total,
      bySeverity,
      tasks: tasks.map((row) => ({
        taskId: row.task_id,
        taskName: row.task_name,
        targets: targetsOf(row.targets_json),
        vulnerabilityCount: row.vulnerability_count,
      })),
    };
  }

  private toIndexed(row: VulnerabilityRow): IndexedVulnerability {
    return {
      uid: row.uid,
      taskId: row.task_id,
      taskName: row.task_name,
      targets: targetsOf(row.targets_json),
      vulnerability: JSON.parse(row.report_json) as Vulnerability,
      indexedAt: row.indexed_at,
    };
  }

  private hasTable(name: string): boolean {
    const row = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name);
    return row !== undefined;
  }

  /**
   * Remove tables from the retired run-dir-keyed schema. The store is the
   * authoritative source now, so an incompatible database starts empty.
   */
  private resetLegacySchema(): void {
    if (!this.hasTable("indexed_tasks")) return;
    this.db.exec(`
      DROP TABLE IF EXISTS vulnerabilities_fts;
      DROP TABLE IF EXISTS vulnerabilities;
      DROP TABLE IF EXISTS indexed_tasks;
    `);
  }
}
