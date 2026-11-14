// @vitest-environment jsdom
import type { Vulnerability } from "@attackgraph/reports";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatBytes,
  ReportPanel,
  type ReportPanelApi,
  severityRank,
  sortVulnerabilities,
} from "./ReportPanel.js";

function vulnerability(overrides: Partial<Vulnerability> = {}): Vulnerability {
  return {
    id: "sql-injection",
    title: "登录接口 SQL 注入",
    description: "登录参数未参数化，可注入 SQL。",
    impact: "可读取全部用户数据。",
    target: "https://example.com",
    technical_analysis: "username 直接拼接进查询。",
    poc_description: "提交 ' OR 1=1 -- 即可绕过。",
    poc_script_code: 'curl -d "username=\' OR 1=1 --" /login',
    remediation_steps: "使用参数化查询。",
    evidence: "响应返回 302 并带 Set-Cookie。",
    assumptions: "",
    counterevidence: "",
    confidence: 0.9,
    severity_change_conditions: "",
    fix_effort: "low",
    cvss_breakdown: {
      attack_vector: "N",
      attack_complexity: "L",
      privileges_required: "N",
      user_interaction: "N",
      scope: "U",
      confidentiality: "H",
      integrity: "H",
      availability: "N",
    },
    cvss_score: 9.1,
    severity: "critical",
    endpoint: "/login",
    method: "POST",
    code_locations: [{ file: "src/auth.ts", line: 42 }],
    created_at: "2026-11-14T00:00:00.000Z",
    ...overrides,
  };
}

function fakeApi(overrides: Partial<ReportPanelApi> = {}): ReportPanelApi {
  return {
    reports: vi.fn(async () => ({
      summary: "## 任务总结\n\n发现一个严重漏洞。",
      vulnerabilities: [
        vulnerability(),
        vulnerability({
          id: "xss",
          title: "搜索反射型 XSS",
          severity: "high",
          cvss_score: 7.2,
          endpoint: undefined,
          method: undefined,
          poc_script_code: "",
          code_locations: [],
        }),
      ],
    })),
    artifacts: vi.fn(async (taskId: string) => ({
      taskId,
      artifacts: [
        {
          kind: "summary",
          name: "task_summary.md",
          bytes: 2048,
          modifiedAt: "2026-11-14T00:00:00.000Z",
        },
        {
          kind: "report",
          name: "vulnerabilities.csv",
          bytes: 128,
          modifiedAt: "2026-11-14T00:00:00.000Z",
        },
      ],
    })),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("report helpers", () => {
  it("ranks severity and sorts by rank then CVSS", () => {
    expect(severityRank("critical")).toBe(0);
    expect(severityRank("info")).toBe(4);
    expect(severityRank("unknown")).toBe(5);

    const sorted = sortVulnerabilities([
      vulnerability({ id: "low", severity: "low", cvss_score: 2 }),
      vulnerability({ id: "crit-low", severity: "critical", cvss_score: 9.1 }),
      vulnerability({ id: "crit-high", severity: "critical", cvss_score: 9.8 }),
    ]);
    expect(sorted.map((item) => item.id)).toEqual(["crit-high", "crit-low", "low"]);
  });

  it("formats byte counts", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });
});

describe("ReportPanel", () => {
  it("renders the task summary, vulnerabilities, and artifacts", async () => {
    render(<ReportPanel taskId="t-1" client={fakeApi()} />);

    expect(await screen.findByText(/发现一个严重漏洞/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: /登录接口 SQL 注入/ })).toBeTruthy();
    expect(screen.getByText("src/auth.ts:42")).toBeTruthy();
    expect(screen.getByText("task_summary.md")).toBeTruthy();
    expect(screen.getByText("2.0 KB")).toBeTruthy();

    const items = screen
      .getAllByRole("button")
      .filter((button) => button.classList.contains("vuln-item"));
    expect(items.map((button) => button.textContent)).toEqual([
      expect.stringContaining("登录接口 SQL 注入"),
      expect.stringContaining("搜索反射型 XSS"),
    ]);

    fireEvent.click(screen.getByRole("button", { name: /搜索反射型 XSS/ }));
    expect(screen.getByRole("heading", { name: "搜索反射型 XSS" })).toBeTruthy();
    expect(screen.queryByText("src/auth.ts:42")).toBeNull();
  });

  it("selects the vulnerability requested by the caller", async () => {
    render(<ReportPanel taskId="t-1" client={fakeApi()} initialVulnerabilityId="xss" />);

    expect(await screen.findByRole("heading", { name: /搜索反射型 XSS/ })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /搜索反射型 XSS/ }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("refetches when the live refresh key changes", async () => {
    const api = fakeApi();
    const { rerender } = render(<ReportPanel taskId="t-1" client={api} refreshKey={0} />);
    await screen.findByText(/发现一个严重漏洞/);
    expect(api.reports).toHaveBeenCalledTimes(1);

    rerender(<ReportPanel taskId="t-1" client={api} refreshKey={1} />);
    await waitFor(() => expect(api.reports).toHaveBeenCalledTimes(2));
  });

  it("filters by severity and reports an empty result", async () => {
    render(<ReportPanel taskId="t-1" client={fakeApi()} />);
    await screen.findByText(/发现一个严重漏洞/);

    const select = screen.getByLabelText("严重度");
    fireEvent.change(select, { target: { value: "medium" } });

    expect(screen.getByText("没有匹配当前严重度的漏洞。")).toBeTruthy();
    expect(screen.queryByText("登录接口 SQL 注入")).toBeNull();
  });

  it("shows empty states when there is no summary or vulnerabilities", async () => {
    render(
      <ReportPanel
        taskId="t-1"
        client={fakeApi({
          reports: vi.fn(async () => ({ summary: null, vulnerabilities: [] })),
          artifacts: vi.fn(async (taskId: string) => ({ taskId, artifacts: [] })),
        })}
      />,
    );

    expect(await screen.findByText("尚无任务总结。")).toBeTruthy();
    expect(screen.getByText("尚未产生漏洞报告。")).toBeTruthy();
    expect(screen.getByText("尚无产出物。")).toBeTruthy();
  });

  it("surfaces load errors and retries", async () => {
    const reports = vi
      .fn<ReportPanelApi["reports"]>()
      .mockRejectedValueOnce(new Error("报告加载失败"))
      .mockResolvedValueOnce({ summary: "恢复", vulnerabilities: [] });
    render(<ReportPanel taskId="t-1" client={fakeApi({ reports })} />);

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "报告加载失败重试");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("恢复")).toBeTruthy();
  });
});
