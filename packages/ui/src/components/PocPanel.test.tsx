// @vitest-environment jsdom
import type { Vulnerability } from "@attackgraph/reports";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IndexedVulnerability } from "../api/client.js";
import { PocPanel } from "./PocPanel.js";

afterEach(() => {
  cleanup();
});

function vulnerability(overrides: Partial<Vulnerability> = {}): Vulnerability {
  return {
    id: "vuln-1",
    title: "登录接口 SQL 注入",
    description: "username 参数未参数化。",
    impact: "可读取任意表。",
    target: "https://example.com",
    technical_analysis: "拼接 SQL 字符串。",
    poc_description: "在 username 里注入 OR 1=1。",
    poc_script_code: "curl -d 'username=admin'\\'' OR 1=1--' https://example.com/login",
    remediation_steps: "改用参数化查询。",
    evidence: "响应返回了用户表前 10 行。",
    assumptions: "需要已存在的用户名。",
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
    cvss_score: 9.8,
    severity: "critical",
    method: "POST",
    endpoint: "/login",
    code_locations: [],
    ...overrides,
  } as Vulnerability;
}

function item(overrides: Partial<Vulnerability> = {}): IndexedVulnerability {
  return {
    uid: "task-1:vuln-1",
    taskId: "task-1",
    taskName: "ctf",
    targets: ["https://example.com"],
    vulnerability: vulnerability(overrides),
    indexedAt: "2026-12-02T00:00:00.000Z",
  };
}

describe("PocPanel", () => {
  it("renders the PoC document sections", () => {
    render(<PocPanel item={item()} />);

    expect(screen.getByText("登录接口 SQL 注入")).toBeTruthy();
    expect(screen.getByText("严重")).toBeTruthy();
    expect(screen.getByText("ctf")).toBeTruthy();
    expect(screen.getByText("在 username 里注入 OR 1=1。")).toBeTruthy();
    expect(screen.getByText(/username=admin/)).toBeTruthy();
    expect(screen.getByText("改用参数化查询。")).toBeTruthy();
    expect(screen.getByText("响应返回了用户表前 10 行。")).toBeTruthy();
  });

  it("renders inline markdown instead of showing raw syntax", () => {
    render(
      <PocPanel
        item={item({
          description: "攻击者可以 **完全** 接管账户，参见 `login()`。",
        })}
      />,
    );
    expect(screen.getByText("完全").tagName).toBe("STRONG");
    expect(screen.getByText("login()").tagName).toBe("CODE");
    expect(screen.queryByText(/\*\*完全\*\*/)).toBeNull();
  });

  it("renders markdown lists as list items", () => {
    render(<PocPanel item={item({ remediation_steps: "- 参数化查询\n- 增加速率限制" })} />);
    const remediation = screen.getByText("7. 修复建议").closest("section");
    const items = remediation?.querySelectorAll("li") ?? [];
    expect([...items].map((node) => node.textContent)).toEqual(["参数化查询", "增加速率限制"]);
  });

  it("drops raw HTML and unsafe link protocols", () => {
    render(
      <PocPanel
        item={item({
          evidence:
            '<img src=x onerror="alert(1)"> [点我](javascript:alert(1)) [安全](https://example.com)',
        })}
      />,
    );
    // 原始 HTML 被禁用，不会产生 <img> 元素。
    expect(document.querySelector("img")).toBeNull();
    // javascript: 链接降级为纯文本，不生成可点击锚点。
    expect(screen.getByText("点我").closest("a")).toBeNull();
    const safe = screen.getByText("安全").closest("a");
    expect(safe?.getAttribute("href")).toBe("https://example.com");
    expect(safe?.getAttribute("rel")).toContain("noopener");
  });

  it("shows request line and CVSS score in the meta block", () => {
    render(<PocPanel item={item()} />);
    // dt/dd 是独立元素，分别断言。
    expect(screen.getByText("请求")).toBeTruthy();
    expect(screen.getAllByText("POST /login").length).toBeGreaterThan(0);
    expect(screen.getByText("9.8")).toBeTruthy();
    // 修复成本 "low" 显示为中文标签。
    expect(screen.getByText("修复成本")).toBeTruthy();
  });

  it("renders the eight CVSS base metrics", () => {
    render(<PocPanel item={item()} />);
    for (const label of [
      "攻击向量",
      "攻击复杂度",
      "所需权限",
      "用户交互",
      "影响范围",
      "机密性",
      "完整性",
      "可用性",
    ]) {
      expect(screen.getAllByText(label, { exact: false }).length).toBeGreaterThan(0);
    }
    expect(screen.getByText("网络 (N)")).toBeTruthy();
  });

  it("omits sections whose content is blank", () => {
    render(<PocPanel item={item({ counterevidence: "", severity_change_conditions: "" })} />);
    expect(screen.queryByText("反证")).toBeNull();
    expect(screen.queryByText("严重度变化条件")).toBeNull();
  });

  it("follows the report template section headings", () => {
    render(<PocPanel item={item()} />);
    for (const heading of [
      "1. 漏洞概述",
      "3. 受影响资产及影响说明",
      "4. 漏洞成因分析",
      "5. 漏洞验证过程（PoC）",
      "7. 修复建议",
    ]) {
      expect(screen.getByText(heading)).toBeTruthy();
    }
    expect(screen.getByText("4.1 根本原因")).toBeTruthy();
    expect(screen.getByText("5.2 复现步骤")).toBeTruthy();
  });

  it("does not render code locations when there are none", () => {
    render(<PocPanel item={item({ code_locations: [] })} />);
    expect(screen.queryByText("代码位置")).toBeNull();
  });

  it("lists code locations with line ranges", () => {
    render(
      <PocPanel
        item={item({
          code_locations: [{ file: "src/db.ts", line: 12, end_line: 14, snippet: "query(sql)" }],
        })}
      />,
    );
    expect(screen.getByText("代码位置")).toBeTruthy();
    expect(screen.getByText("src/db.ts:12-14")).toBeTruthy();
    expect(screen.getByText("query(sql)")).toBeTruthy();
  });

  it("calls onClose from the × button", () => {
    const onClose = vi.fn();
    render(<PocPanel item={item()} onClose={onClose} />);
    fireEvent.click(screen.getByTitle("关闭"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hides the close button when no handler is given", () => {
    render(<PocPanel item={item()} />);
    expect(screen.queryByTitle("关闭")).toBeNull();
  });
});
