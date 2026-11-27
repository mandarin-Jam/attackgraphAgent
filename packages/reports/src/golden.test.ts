import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { listTaskArtifacts } from "./artifacts.js";
import { type CoverageEntry, renderCoverageJson, writeCoverageJson } from "./coverage.js";
import { scoreVulnerability } from "./cvss.js";
import { deduplicateVulnerabilities } from "./dedupe.js";
import {
  renderVulnerabilitiesCsv,
  renderVulnerabilityArtifacts,
  sanitizeCsvCell,
  writeVulnerabilityArtifacts,
} from "./render.js";
import { renderSarif, writeSarif } from "./sarif.js";
import { buildTaskSummary, writeTaskSummary } from "./summary.js";
import { parseVulnerability, type Vulnerability, VulnerabilitySchema } from "./vulnerability.js";

const goldenDir = join(fileURLToPath(new URL(".", import.meta.url)), "__fixtures__", "golden");
const updateGolden = process.env.UPDATE_GOLDEN === "1";

interface GoldenInput {
  task: {
    name: string;
    targets: string[];
    startedAt: string;
    endedAt: string;
  };
  generatedAt: string;
  testType: "black_box" | "gray_box" | "white_box" | "unknown";
  frameworks: string[];
  coverage: CoverageEntry[];
  vulnerabilities: unknown[];
}

async function loadInput(): Promise<GoldenInput> {
  return JSON.parse(await readFile(join(goldenDir, "input.json"), "utf8")) as GoldenInput;
}

/** Score and dedupe fixture reports exactly as the service pipeline does. */
function prepare(input: GoldenInput): Vulnerability[] {
  const scored = input.vulnerabilities.map((entry) =>
    scoreVulnerability(parseVulnerability(entry)),
  );
  const { unique, duplicates } = deduplicateVulnerabilities(scored);
  expect(duplicates).toEqual([]);
  return unique;
}

/** Git may check fixtures out with CRLF on Windows; compare logical lines. */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

async function expectGolden(relativePath: string, actual: string): Promise<void> {
  const path = join(goldenDir, relativePath);
  if (updateGolden) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, actual, "utf8");
  }
  const expected = await readFile(path, "utf8");
  expect(
    normalizeNewlines(actual),
    `${relativePath} 与黄金文件不一致；如需更新请设置 UPDATE_GOLDEN=1`,
  ).toBe(normalizeNewlines(expected));
}

describe("RPT-7 golden report pipeline", () => {
  it("derives CVSS scores from the fixture metrics", async () => {
    const reports = prepare(await loadInput());
    expect(reports.map((report) => [report.id, report.cvss_score, report.severity])).toEqual([
      ["sql-injection-login", 9.1, "critical"],
      ["reflected-xss-search", 6.1, "medium"],
      ["missing-security-headers", 0, "info"],
    ]);
  });

  it("renders every artifact byte for byte", async () => {
    const input = await loadInput();
    const reports = prepare(input);

    const artifacts = renderVulnerabilityArtifacts(reports, {
      taskId: "golden-task",
      generatedAt: input.generatedAt,
    });
    for (const file of artifacts.markdown) {
      await expectGolden(join("vulnerabilities", file.filename), file.content);
    }
    await expectGolden("vulnerabilities.json", artifacts.json);
    await expectGolden("vulnerabilities.csv", artifacts.csv);

    await expectGolden("report.sarif", renderSarif(reports));
    await expectGolden(
      "coverage.json",
      renderCoverageJson({
        task_id: "golden-task",
        generated_at: input.generatedAt,
        entries: input.coverage,
      }),
    );

    const summary = buildTaskSummary({
      task: input.task,
      vulnerabilities: reports,
      coverage: input.coverage,
      testType: input.testType,
      frameworks: input.frameworks,
      generatedAt: input.generatedAt,
    });
    await expectGolden("task_summary.md", summary.markdown);
  });

  const runDir = join(
    tmpdir(),
    `attackgraph-rpt7-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );

  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true });
  });

  it("writes the full delivery set into a run directory", async () => {
    const input = await loadInput();
    const reports = prepare(input);

    await writeVulnerabilityArtifacts(runDir, reports, {
      taskId: "golden-task",
      generatedAt: input.generatedAt,
    });
    await writeSarif(runDir, reports);
    await writeCoverageJson(runDir, {
      task_id: "golden-task",
      generated_at: input.generatedAt,
      entries: input.coverage,
    });
    const summary = buildTaskSummary({
      task: input.task,
      vulnerabilities: reports,
      coverage: input.coverage,
      testType: input.testType,
      frameworks: input.frameworks,
      generatedAt: input.generatedAt,
    });
    await writeTaskSummary(runDir, summary.sections, {
      task: input.task,
      generatedAt: input.generatedAt,
      vulnerabilityCount: reports.length,
    });

    const artifacts = await listTaskArtifacts(runDir);
    expect(artifacts.map((artifact) => artifact.name).sort()).toEqual([
      "coverage.json",
      "report.sarif",
      "task_summary.md",
      "vulnerabilities.csv",
      "vulnerabilities.json",
      "vulnerabilities/missing-security-headers.md",
      "vulnerabilities/reflected-xss-search.md",
      "vulnerabilities/sql-injection-login.md",
    ]);

    const writtenSummary = await readFile(join(runDir, "task_summary.md"), "utf8");
    const goldenSummary = await readFile(join(goldenDir, "task_summary.md"), "utf8");
    expect(normalizeNewlines(writtenSummary)).toBe(normalizeNewlines(goldenSummary));
  });
});

/** Minimal RFC 4180 reader used to assert injection protection after parsing. */
function parseCsv(contents: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < contents.length; index += 1) {
    const char = contents[index];
    if (quoted) {
      if (char === '"' && contents[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (char !== "\r") {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => !(cells.length === 1 && cells[0] === ""));
}

describe("RPT-7 CSV injection protection", () => {
  const payloads = ["=1+1", "+1+1", "-1+1", "@SUM(A1)", "\t=1+1", "\r=1+1"];

  function reportWithTitle(title: string): Vulnerability {
    return parseVulnerability({
      ...JSON.parse(JSON.stringify(fixtureBase)),
      title,
    });
  }

  const fixtureBase = {
    id: "injection",
    title: "placeholder",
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
    confidence: 0.5,
    severity_change_conditions: "",
    fix_effort: "low",
    cvss_breakdown: {
      attack_vector: "N",
      attack_complexity: "L",
      privileges_required: "N",
      user_interaction: "N",
      scope: "U",
      confidentiality: "N",
      integrity: "N",
      availability: "N",
    },
    severity: "info",
    code_locations: [],
    created_at: "2026-11-14T00:00:00.000Z",
  };

  it.each(payloads)("neutralizes %j in every rendered cell", (payload) => {
    const csv = renderVulnerabilitiesCsv([
      reportWithTitle(payload),
      reportWithTitle(`${payload} 正常标题`),
    ]);
    const rows = parseCsv(csv);
    const header = rows[0] ?? [];
    const titleIndex = header.indexOf("title");
    expect(titleIndex).toBeGreaterThanOrEqual(0);

    for (const row of rows.slice(1)) {
      const cell = row[titleIndex] ?? "";
      expect(cell.startsWith("'")).toBe(true);
      expect(cell.slice(1).replace(/^[\r\n]/, "")).toContain(payload.replace(/^[\r\n]/, ""));
      // After parsing, no cell may present a live formula trigger to a spreadsheet.
      expect(/^[=+\-@]/.test(cell)).toBe(false);
    }
  });

  it("leaves normal cells and numeric columns untouched", () => {
    const csv = renderVulnerabilitiesCsv([reportWithTitle("正常标题")]);
    const rows = parseCsv(csv);
    const header = rows[0] ?? [];
    const row = rows[1] ?? [];
    expect(row[header.indexOf("title")]).toBe("正常标题");
    expect(row[header.indexOf("confidence")]).toBe("0.5");
    expect(row[header.indexOf("cvss_score")]).toBe("");
  });

  it("does not mutate text outside the dashboard trigger set", () => {
    expect(sanitizeCsvCell("正常, 含逗号")).toBe("正常, 含逗号");
    expect(sanitizeCsvCell("1+1")).toBe("1+1");
  });

  it("keeps the fixture report schema-valid after JSON round-trip", () => {
    expect(VulnerabilitySchema.safeParse(JSON.parse(JSON.stringify(fixtureBase))).success).toBe(
      true,
    );
  });
});
