// @vitest-environment jsdom
import type { AttackgraphEventEnvelope } from "@attackgraph/ipc";
import type { Vulnerability } from "@attackgraph/reports";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IndexedVulnerability } from "../api/client.js";
import { VulnPane } from "./VulnPane.js";

afterEach(() => {
  cleanup();
});

function vulnerability(title: string): Vulnerability {
  return {
    id: title,
    title,
    description: "d",
    impact: "i",
    target: "https://example.com",
    technical_analysis: "t",
    poc_description: "p",
    poc_script_code: "curl",
    remediation_steps: "r",
    evidence: "e",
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
    cvss_score: 9.8,
    severity: "critical",
    code_locations: [],
    created_at: "2026-12-02T00:00:00.000Z",
  } as Vulnerability;
}

function item(title: string): IndexedVulnerability {
  return {
    uid: `task-1:${title}`,
    taskId: "task-1",
    taskName: "task",
    targets: ["https://example.com"],
    vulnerability: vulnerability(title),
    indexedAt: "2026-12-02T00:00:00.000Z",
  };
}

describe("VulnPane", () => {
  it("queries vulnerabilities scoped to the given task", async () => {
    const listVulnerabilities = vi.fn().mockResolvedValue({ total: 1, items: [item("SQL 注入")] });
    render(<VulnPane client={{ listVulnerabilities }} taskId="task-1" />);

    await waitFor(() => expect(screen.getByText("SQL 注入")).toBeTruthy());
    expect(listVulnerabilities).toHaveBeenCalledWith(expect.objectContaining({ taskId: "task-1" }));
  });

  it("omits taskId when none is provided (global view)", async () => {
    const listVulnerabilities = vi.fn().mockResolvedValue({ total: 0, items: [] });
    render(<VulnPane client={{ listVulnerabilities }} />);
    await waitFor(() => expect(listVulnerabilities).toHaveBeenCalled());
    expect(listVulnerabilities.mock.calls[0]?.[0]).not.toHaveProperty("taskId");
  });

  it("refreshes when a vulnerability.created event arrives", async () => {
    let handler: ((envelope: AttackgraphEventEnvelope) => void) | undefined;
    const listVulnerabilities = vi
      .fn()
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({ total: 1, items: [item("新增漏洞")] });

    render(
      <VulnPane
        client={{
          listVulnerabilities,
          watchTask: (_taskId, next) => {
            handler = next;
            return () => {
              handler = undefined;
            };
          },
        }}
        taskId="task-1"
      />,
    );

    await waitFor(() => expect(listVulnerabilities).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("新增漏洞")).toBeNull();

    act(() => {
      handler?.({
        taskId: "task-1",
        event: "vulnerability.created",
        payload: { id: "x", title: "新增漏洞", severity: "critical" },
      });
    });

    await waitFor(() => expect(screen.getByText("新增漏洞")).toBeTruthy());
    expect(listVulnerabilities).toHaveBeenCalledTimes(2);
  });

  it("reloads when refreshKey changes (e.g. after a task is deleted)", async () => {
    const listVulnerabilities = vi
      .fn()
      .mockResolvedValueOnce({ total: 1, items: [item("残留漏洞")] })
      .mockResolvedValueOnce({ total: 0, items: [] });
    const { rerender } = render(
      <VulnPane client={{ listVulnerabilities }} taskId="task-1" refreshKey={0} />,
    );

    await waitFor(() => expect(screen.getByText("残留漏洞")).toBeTruthy());

    rerender(<VulnPane client={{ listVulnerabilities }} taskId="task-1" refreshKey={1} />);

    await waitFor(() => expect(screen.queryByText("残留漏洞")).toBeNull());
    expect(listVulnerabilities).toHaveBeenCalledTimes(2);
  });
});
