import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CoverageReport,
  parseCoverageReport,
  renderCoverageJson,
  summarizeCoverage,
  writeCoverageJson,
} from "./coverage.js";

function coverage(overrides: Partial<CoverageReport> = {}): CoverageReport {
  return {
    task_id: "task-1",
    generated_at: "2026-11-14T00:00:00.000Z",
    entries: [
      {
        surface: "认证",
        status: "tested",
        notes: "已覆盖登录/登出",
        needs_follow_up: false,
        findings: 1,
      },
      {
        surface: "上传",
        status: "partial",
        notes: "仅测了图片",
        needs_follow_up: true,
        findings: 0,
      },
      { surface: "支付", status: "not_tested", notes: "", needs_follow_up: true, findings: 0 },
      {
        surface: "移动端",
        status: "not_applicable",
        notes: "不在范围",
        needs_follow_up: false,
        findings: 0,
      },
    ],
    ...overrides,
  };
}

describe("parseCoverageReport", () => {
  it("applies defaults for notes, follow-up, and findings", () => {
    const parsed = parseCoverageReport({
      task_id: "t",
      generated_at: "2026-11-14T00:00:00.000Z",
      entries: [{ surface: "API", status: "tested" }],
    });
    expect(parsed.entries[0]).toEqual({
      surface: "API",
      status: "tested",
      notes: "",
      needs_follow_up: false,
      findings: 0,
    });
  });

  it("rejects unknown statuses, blank surfaces, and unknown fields", () => {
    expect(() =>
      parseCoverageReport({ ...coverage(), entries: [{ surface: "x", status: "done" }] }),
    ).toThrow(/coverage 校验失败/);
    expect(() =>
      parseCoverageReport({ ...coverage(), entries: [{ surface: "  ", status: "tested" }] }),
    ).toThrow(/surface/);
    expect(() => parseCoverageReport({ ...coverage(), extra: 1 })).toThrow(/校验失败/);
  });
});

describe("summarizeCoverage", () => {
  it("counts statuses, follow-ups, and findings", () => {
    expect(summarizeCoverage(coverage().entries)).toEqual({
      total: 4,
      tested: 1,
      partial: 1,
      notTested: 1,
      notApplicable: 1,
      needsFollowUp: 2,
      findings: 1,
    });
  });
});

describe("renderCoverageJson", () => {
  it("sorts entries deterministically and validates the document", () => {
    const json = renderCoverageJson(coverage());
    const parsed = parseCoverageReport(JSON.parse(json));
    const surfaces = parsed.entries.map((entry) => entry.surface);
    expect([...surfaces].sort((a, b) => a.localeCompare(b))).toEqual(surfaces);
    expect(json.endsWith("\n")).toBe(true);
  });
});

describe("writeCoverageJson", () => {
  const runDir = join(
    tmpdir(),
    `attackgraph-rpt5-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );

  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true });
  });

  it("writes coverage.json atomically", async () => {
    const paths = await writeCoverageJson(runDir, coverage());
    expect(paths.coverage.endsWith("coverage.json")).toBe(true);
    const parsed = parseCoverageReport(JSON.parse(await readFile(paths.coverage, "utf8")));
    expect(parsed.task_id).toBe("task-1");
  });
});
