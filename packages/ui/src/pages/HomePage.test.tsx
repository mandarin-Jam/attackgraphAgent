// @vitest-environment jsdom
import type { Vulnerability } from "@attackgraph/reports";
import type { ModelCatalog, TaskRecord } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomePage, type HomePageApi } from "./HomePage.js";

function vulnerability(overrides: Partial<Vulnerability> = {}): Vulnerability {
  return {
    id: "V1",
    title: "SQL 注入",
    description: "登录接口存在注入",
    impact: "可读取数据库",
    target: "https://example.com",
    technical_analysis: "拼接 SQL",
    poc_description: "提交单引号",
    poc_script_code: "' OR 1=1 --",
    remediation_steps: "使用参数化查询",
    evidence: "HTTP 500",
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
    severity: "high",
    created_at: "2026-11-14T00:00:00.000Z",
    code_locations: [],
    ...overrides,
  };
}

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "t-1",
    name: "外部评估",
    targets: ["https://example.com"],
    mode: "single",
    model: "fake-model",
    status: "completed",
    createdAt: "2026-11-14T00:00:00.000Z",
    runDir: "/runs/t-1",
    chains: ["root"],
    ...overrides,
  };
}

interface FakeApi extends HomePageApi {
  createTask: ReturnType<typeof vi.fn>;
  listModels: ReturnType<typeof vi.fn>;
}

const DEFAULT_MODEL_CATALOG: ModelCatalog = {
  models: [
    { value: "deepseek/deepseek-chat", provider: "deepseek", model: "deepseek-chat" },
    { value: "deepseek/deepseek-reasoner", provider: "deepseek", model: "deepseek-reasoner" },
  ],
  errors: [],
};

function fakeApi(options: {
  tasks?: TaskRecord[];
  reports?: Record<string, Vulnerability[]>;
  models?: ModelCatalog;
}): FakeApi {
  const tasks = options.tasks ?? [task()];
  const entries = tasks.flatMap((record) =>
    (options.reports?.[record.id] ?? []).map((report) => ({
      uid: `${record.runDir}/${report.id}`,
      taskId: record.id,
      taskName: record.name,
      targets: record.targets,
      runsRoot: "/runs",
      runDir: record.runDir,
      vulnerability: report,
      indexedAt: "2026-11-14T00:00:00.000Z",
    })),
  );
  return {
    listTasks: vi.fn(async () => tasks),
    listModels: vi.fn(async () => options.models ?? DEFAULT_MODEL_CATALOG),
    createTask: vi.fn(async (file) => task({ id: "t-new", name: file.task.name })),
    pauseTask: vi.fn(async () => task({ status: "paused" })),
    resumeTask: vi.fn(async () => task({ status: "running" })),
    cancelTask: vi.fn(async () => task({ status: "cancelled" })),
    deleteTask: vi.fn(async () => undefined),
    listVulnerabilities: vi.fn(async (query = {}) => {
      const filtered = entries.filter(
        (entry) =>
          (query.severity === undefined || entry.vulnerability.severity === query.severity) &&
          (query.runDir === undefined || entry.runDir === query.runDir) &&
          (query.q === undefined ||
            entry.vulnerability.title.toLowerCase().includes(query.q.toLowerCase())),
      );
      const offset = query.offset ?? 0;
      const limit = query.limit ?? filtered.length;
      return { total: filtered.length, items: filtered.slice(offset, offset + limit) };
    }),
    vulnerabilityStats: vi.fn(async () => {
      const bySeverity: Record<string, number> = {};
      const indexedTasks = new Map<string, (typeof entries)[number] & { count: number }>();
      for (const entry of entries) {
        bySeverity[entry.vulnerability.severity] =
          (bySeverity[entry.vulnerability.severity] ?? 0) + 1;
        const existing = indexedTasks.get(entry.runDir);
        indexedTasks.set(entry.runDir, { ...entry, count: (existing?.count ?? 0) + 1 });
      }
      return {
        total: entries.length,
        bySeverity,
        tasks: [...indexedTasks.values()].map((entry) => ({
          taskId: entry.taskId,
          taskName: entry.taskName,
          targets: entry.targets,
          runsRoot: entry.runsRoot,
          runDir: entry.runDir,
          vulnerabilityCount: entry.count,
        })),
      };
    }),
  } as FakeApi;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("HomePage", () => {
  it("aggregates cross-task vulnerabilities and opens the PoC document", async () => {
    const api = fakeApi({
      tasks: [task(), task({ id: "t-2", name: "内网评估" })],
      reports: {
        "t-1": [vulnerability()],
        "t-2": [vulnerability({ id: "V2", title: "弱口令", severity: "medium", cvss_score: 5.3 })],
      },
    });
    const onSelectTask = vi.fn();
    render(<HomePage client={api} onSelectTask={onSelectTask} taskPollIntervalMs={1_000_000} />);

    fireEvent.click(screen.getByRole("tab", { name: "漏洞管理" }));
    expect(await screen.findByText("SQL 注入")).toBeTruthy();
    expect(await screen.findByText("弱口令")).toBeTruthy();
    expect(api.listVulnerabilities).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "current" }),
    );
    expect(api.vulnerabilityStats).toHaveBeenCalledWith("current");

    fireEvent.change(screen.getByLabelText("严重度"), { target: { value: "high" } });
    await waitFor(() => expect(screen.queryByText("弱口令")).toBeNull());
    expect(screen.getByText("SQL 注入")).toBeTruthy();

    fireEvent.click(screen.getByText("SQL 注入"));
    const dialog = await screen.findByRole("dialog", { name: "SQL 注入" });
    expect(within(dialog).getByText("' OR 1=1 --")).toBeTruthy();
    expect(within(dialog).getByText("外部评估")).toBeTruthy();
    expect(within(dialog).getByText("提交单引号")).toBeTruthy();
    expect(onSelectTask).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByText("SQL 注入"));
  });

  it("paginates vulnerabilities ten per page", async () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      vulnerability({ id: `V${index}`, title: `漏洞 ${index}` }),
    );
    const api = fakeApi({ tasks: [task()], reports: { "t-1": many } });
    render(<HomePage client={api} onSelectTask={() => undefined} taskPollIntervalMs={1_000_000} />);

    fireEvent.click(screen.getByRole("tab", { name: "漏洞管理" }));
    expect(await screen.findByText("漏洞 0")).toBeTruthy();
    expect(screen.queryByText("漏洞 10")).toBeNull();
    expect(screen.getByText(/第 1 \/ 2 页/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(await screen.findByText("漏洞 10")).toBeTruthy();
    expect(screen.queryByText("漏洞 0")).toBeNull();
    expect(screen.getByText(/第 2 \/ 2 页/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "下一页" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    fireEvent.click(screen.getByRole("button", { name: "上一页" }));
    expect(await screen.findByText("漏洞 0")).toBeTruthy();
    expect((screen.getByRole("button", { name: "上一页" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("switches between task and vulnerability subpages", async () => {
    const api = fakeApi({ tasks: [] });
    render(<HomePage client={api} onSelectTask={() => undefined} taskPollIntervalMs={1_000_000} />);

    const tasksTab = screen.getByRole("tab", { name: "任务管理" });
    expect(tasksTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("heading", { name: "任务控制台" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "漏洞管理" })).toBeNull();

    const vulnTab = screen.getByRole("tab", { name: "漏洞管理" });
    fireEvent.click(vulnTab);
    expect(vulnTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("region", { name: "漏洞管理" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "任务控制台" })).toBeNull();
  });

  it("creates a task without budget or concurrency limits", async () => {
    const api = fakeApi({ tasks: [] });
    render(<HomePage client={api} onSelectTask={() => undefined} taskPollIntervalMs={1_000_000} />);

    const trigger = await screen.findByRole("button", { name: "新建任务" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(trigger);

    const create = await screen.findByRole("dialog", { name: "新建任务" });
    fireEvent.change(within(create).getByLabelText("任务名称"), {
      target: { value: "新评估" },
    });
    fireEvent.change(within(create).getByLabelText("目标"), {
      target: { value: "https://one.example\nhttps://two.example" },
    });
    await within(create).findByRole("option", { name: "deepseek/deepseek-chat" });
    fireEvent.change(within(create).getByLabelText("模型"), {
      target: { value: "deepseek/deepseek-chat" },
    });

    expect(within(create).queryByLabelText("预算 USD")).toBeNull();
    expect(within(create).queryByLabelText("最大轮次")).toBeNull();
    expect(within(create).queryByLabelText("最多 Agent")).toBeNull();
    expect(within(create).queryByLabelText("最多沙箱")).toBeNull();

    fireEvent.click(within(create).getByRole("button", { name: "创建任务" }));

    await waitFor(() => expect(api.createTask).toHaveBeenCalledTimes(1));
    expect(api.createTask.mock.calls[0]?.[0]).toEqual({
      version: 1,
      task: {
        name: "新评估",
        targets: ["https://one.example", "https://two.example"],
        mode: "single",
        model: "deepseek/deepseek-chat",
      },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText(/任务「新评估」已创建/)).toBeTruthy();
  });

  it("explains why no models are selectable", async () => {
    const api = fakeApi({
      tasks: [],
      models: {
        models: [],
        errors: [{ provider: "unknown", message: "未配置模型 API Key 或 Base URL" }],
      },
    });
    render(<HomePage client={api} onSelectTask={() => undefined} taskPollIntervalMs={1_000_000} />);

    fireEvent.click(await screen.findByRole("button", { name: "新建任务" }));
    const create = await screen.findByRole("dialog", { name: "新建任务" });

    expect(await within(create).findByText("未配置模型 API Key 或 Base URL")).toBeTruthy();
    expect((within(create).getByLabelText("模型") as HTMLSelectElement).disabled).toBe(true);
  });

  it("closes the create dialog without submitting", async () => {
    const api = fakeApi({ tasks: [] });
    render(<HomePage client={api} onSelectTask={() => undefined} taskPollIntervalMs={1_000_000} />);

    fireEvent.click(await screen.findByRole("button", { name: "新建任务" }));
    const create = await screen.findByRole("dialog", { name: "新建任务" });
    fireEvent.click(within(create).getByRole("button", { name: "取消" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.createTask).not.toHaveBeenCalled();
  });
});
