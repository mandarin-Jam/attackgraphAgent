import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  parseVulnerabilityList,
  SEVERITY_LEVELS,
  type Severity,
  SeveritySchema,
  taskRunPaths,
  type Vulnerability,
} from "@attackgraph/reports";
import { AttackgraphError, type TaskRecord } from "@attackgraph/shared";

/**
 * Global, rebuildable index of task vulnerabilities. The run directory stays
 * the source of truth; this database only aggregates reports across working
 * directories. Deleting the database file must never lose task data.
 */

export const DEFAULT_VULN_DB_FILENAME = "attackgraph.db";

/** Fixed per-user data location; independent of the launch directory. */
export function defaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const override = env.ATTACKGRAPH_DATA_DIR;
  if (override !== undefined && override.trim().length > 0) return resolve(override);
  const dataHome = env.XDG_DATA_HOME;
  const localAppData = env.LOCALAPPDATA;
  const base =
    dataHome !== undefined && dataHome.trim().length > 0
      ? dataHome
      : process.platform === "win32" && localAppData !== undefined && localAppData.trim().length > 0
        ? localAppData
        : join(home, ".local", "share");
  return join(base, "attackgraph");
}

export function defaultVulnDbPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const override = env.ATTACKGRAPH_DB_PATH;
  if (override !== undefined && override.trim().length > 0) return resolve(override);
  return join(defaultDataDir(env, home), DEFAULT_VULN_DB_FILENAME);
}

export interface VulnIndexOptions {
  dbPath: string;
  now?: () => Date;
}

export interface VulnQuery {
  /** Free-text match over title, description, target, endpoint, CWE and CVE. */
  q?: string;
  severity?: Severity;
  taskId?: string;
  /** Restrict to one task snapshot (absolute run directory). */
  runDir?: string;
  /** Restrict to one working directory (absolute runs root). */
  runsRoot?: string;
  limit?: number;
  offset?: number;
}

export interface IndexedVulnerability {
  uid: string;
  taskId: string;
  taskName: string;
  targets: string[];
  runsRoot: string;
  runDir: string;
  vulnerability: Vulnerability;
  indexedAt: string;
}

export interface IndexedTaskSummary {
  taskId: string;
  taskName: string;
  targets: string[];
  runsRoot: string;
  runDir: string;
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
  run_dir: string;
  task_id: string;
  runs_root: string;
  task_name: string;
  targets_json: string;
  report_json: string;
  indexed_at: string;
}

/** Stable global key: the same vuln id may exist in two working directories. */
export function vulnerabilityUid(runDir: string, vulnId: string): string {
  return createHash("sha256")
    .update(`${resolve(runDir)}\u0000${vulnId}`)
    .digest("hex");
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

      CREATE TABLE IF NOT EXISTS indexed_tasks (
        run_dir TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        runs_root TEXT NOT NULL,
        name TEXT NOT NULL,
        targets_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS indexed_tasks_task_id ON indexed_tasks(task_id);
      CREATE INDEX IF NOT EXISTS indexed_tasks_runs_root ON indexed_tasks(runs_root);

      CREATE TABLE IF NOT EXISTS vulnerabilities (
        uid TEXT PRIMARY KEY,
        run_dir TEXT NOT NULL REFERENCES indexed_tasks(run_dir) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        runs_root TEXT NOT NULL,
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
        UNIQUE(run_dir, vuln_id)
      );
      CREATE INDEX IF NOT EXISTS vulnerabilities_task ON vulnerabilities(task_id);
      CREATE INDEX IF NOT EXISTS vulnerabilities_run_dir ON vulnerabilities(run_dir);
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
    `);
  }

  close(): void {
    this.db.close();
  }

  /** Idempotent task upsert; also refreshes display metadata. */
  upsertTask(record: TaskRecord, runsRoot: string): void {
    const indexedAt = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO indexed_tasks
           (run_dir, task_id, runs_root, name, targets_json, created_at, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_dir) DO UPDATE SET
           task_id = excluded.task_id,
           runs_root = excluded.runs_root,
           name = excluded.name,
           targets_json = excluded.targets_json,
           created_at = excluded.created_at,
           indexed_at = excluded.indexed_at`,
      )
      .run(
        resolve(record.runDir),
        record.id,
        resolve(runsRoot),
        record.name,
        JSON.stringify(record.targets),
        record.createdAt,
        indexedAt,
      );
  }

  /** Replace all indexed reports for one task in a single transaction. */
  replaceTaskVulnerabilities(
    record: TaskRecord,
    runsRoot: string,
    reports: readonly Vulnerability[],
  ): void {
    const runDir = resolve(record.runDir);
    const indexedAt = this.now().toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.upsertTask(record, runsRoot);
      for (const uid of this.uidsForRunDir(runDir)) this.deleteByUid(uid);
      for (const report of reports)
        this.insertVulnerability(runDir, runsRoot, record, report, indexedAt);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Remove every indexed report belonging to one run directory. */
  deleteRunDir(runDir: string): void {
    const resolved = resolve(runDir);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const uid of this.uidsForRunDir(resolved)) this.deleteByUid(uid);
      this.db.prepare("DELETE FROM indexed_tasks WHERE run_dir = ?").run(resolved);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Read `vulnerabilities.json` from disk and replace one task's rows. */
  async syncTask(record: TaskRecord, runsRoot: string): Promise<number> {
    const path = taskRunPaths(record.runDir).vulnerabilitiesJson;
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.replaceTaskVulnerabilities(record, runsRoot, []);
        return 0;
      }
      throw error;
    }

    const parsed: unknown = JSON.parse(text);
    const reports = parseVulnerabilityList(parsed).vulnerabilities;
    this.replaceTaskVulnerabilities(record, runsRoot, reports);
    return reports.length;
  }

  /**
   * Index every run directory under `runsRoot`, then prune rows for this root
   * whose directory no longer exists. Returns the number of indexed reports.
   */
  async reindexRunsRoot(
    runsRoot: string,
    readTask: (runDir: string) => Promise<TaskRecord>,
  ): Promise<number> {
    const root = resolve(runsRoot);
    let entries: string[];
    try {
      entries = (await readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.pruneRunsRoot(root);
        return 0;
      }
      throw error;
    }

    let indexed = 0;
    for (const name of entries) {
      const runDir = join(root, name);
      try {
        const record = await readTask(runDir);
        indexed += await this.syncTask(record, root);
      } catch (error) {
        if (error instanceof AttackgraphError && error.code === "NOT_FOUND") continue;
        throw error;
      }
    }
    this.pruneRunsRoot(root);
    return indexed;
  }

  /** Delete index rows for run directories under `runsRoot` that are gone. */
  pruneRunsRoot(runsRoot: string): number {
    const root = resolve(runsRoot);
    const rows = this.db
      .prepare("SELECT run_dir FROM indexed_tasks WHERE runs_root = ?")
      .all(root) as Array<{ run_dir: string }>;
    let removed = 0;
    for (const row of rows) {
      if (existsSync(row.run_dir)) continue;
      this.deleteRunDir(row.run_dir);
      removed += 1;
    }
    return removed;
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
    if (query.runDir !== undefined) {
      where.push("v.run_dir = ?");
      params.push(resolve(query.runDir));
    }
    if (query.runsRoot !== undefined) {
      where.push("v.runs_root = ?");
      params.push(resolve(query.runsRoot));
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
        `SELECT v.uid, v.run_dir, v.task_id, v.runs_root, t.name AS task_name,
                t.targets_json, v.report_json, v.indexed_at
           FROM vulnerabilities v
           JOIN indexed_tasks t ON t.run_dir = v.run_dir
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
        `SELECT v.uid, v.run_dir, v.task_id, v.runs_root, t.name AS task_name,
                t.targets_json, v.report_json, v.indexed_at
           FROM vulnerabilities v
           JOIN indexed_tasks t ON t.run_dir = v.run_dir
          WHERE v.uid = ?`,
      )
      .get(uid) as unknown as VulnerabilityRow | undefined;
    return row === undefined ? undefined : this.toIndexed(row);
  }

  stats(runsRoot?: string): VulnStats {
    const bySeverity = Object.fromEntries(
      SEVERITY_ORDER.map((severity) => [severity, 0]),
    ) as Record<Severity, number>;
    const root = runsRoot === undefined ? undefined : resolve(runsRoot);
    const counts = this.db
      .prepare(
        `SELECT severity, COUNT(*) AS count
           FROM vulnerabilities
           ${root === undefined ? "" : "WHERE runs_root = ?"}
          GROUP BY severity`,
      )
      .all(...(root === undefined ? [] : [root])) as Array<{ severity: string; count: number }>;
    let total = 0;
    for (const row of counts) {
      total += row.count;
      if (SeveritySchema.safeParse(row.severity).success) {
        bySeverity[row.severity as Severity] = row.count;
      }
    }

    const tasks = this.db
      .prepare(
        `SELECT t.task_id, t.name AS task_name, t.targets_json, t.runs_root, t.run_dir,
                COUNT(v.uid) AS vulnerability_count
           FROM indexed_tasks t
           JOIN vulnerabilities v ON v.run_dir = t.run_dir
          ${root === undefined ? "" : "WHERE t.runs_root = ?"}
          GROUP BY t.run_dir
          ORDER BY t.created_at DESC, t.run_dir ASC`,
      )
      .all(...(root === undefined ? [] : [root])) as Array<{
      task_id: string;
      task_name: string;
      targets_json: string;
      runs_root: string;
      run_dir: string;
      vulnerability_count: number;
    }>;

    return {
      total,
      bySeverity,
      tasks: tasks.map((row) => ({
        taskId: row.task_id,
        taskName: row.task_name,
        targets: targetsOf(row.targets_json),
        runsRoot: row.runs_root,
        runDir: row.run_dir,
        vulnerabilityCount: row.vulnerability_count,
      })),
    };
  }

  private insertVulnerability(
    runDir: string,
    runsRoot: string,
    record: TaskRecord,
    report: Vulnerability,
    indexedAt: string,
  ): void {
    const uid = vulnerabilityUid(runDir, report.id);
    this.db
      .prepare(
        `INSERT INTO vulnerabilities
           (uid, run_dir, task_id, runs_root, vuln_id, title, description, severity,
            confidence, cvss_score, target, endpoint, method, cwe, cve, node_id,
            created_at, report_json, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        uid,
        runDir,
        record.id,
        resolve(runsRoot),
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
  }

  private deleteByUid(uid: string): void {
    this.db.prepare("DELETE FROM vulnerabilities WHERE uid = ?").run(uid);
    this.db.prepare("DELETE FROM vulnerabilities_fts WHERE uid = ?").run(uid);
  }

  private uidsForRunDir(runDir: string): string[] {
    return (
      this.db.prepare("SELECT uid FROM vulnerabilities WHERE run_dir = ?").all(runDir) as Array<{
        uid: string;
      }>
    ).map((row) => row.uid);
  }

  private toIndexed(row: VulnerabilityRow): IndexedVulnerability {
    return {
      uid: row.uid,
      taskId: row.task_id,
      taskName: row.task_name,
      targets: targetsOf(row.targets_json),
      runsRoot: row.runs_root,
      runDir: row.run_dir,
      vulnerability: JSON.parse(row.report_json) as Vulnerability,
      indexedAt: row.indexed_at,
    };
  }
}
