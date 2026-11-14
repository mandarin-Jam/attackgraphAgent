// @vitest-environment jsdom
import type { Vulnerability } from "@attackgraph/reports";
import type { GlobalConfig, TaskRecord } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomePage, type HomePageApi } from "./HomePage.js";

const LIMITS: GlobalConfig["limits"] = {
  max_concurrent_tasks: 2,
  max_total_agents: 8,
  max_total_sandboxes: 4,
};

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
  updateProfiles: ReturnType<typeof vi.fn>;
  createTask: ReturnType<typeof vi.fn>;
}

function fakeApi(options: {
  tasks?: TaskRecord[];
  reports?: Record<string, Vulnerability[]>;
  config?: GlobalConfig;
}): FakeApi {
  let config: GlobalConfig = options.config ?? {
    profiles: { fast: { budget: { max_usd: 5, max_turns: 40 } } },
    limits: LIMITS,
  };
  return {
    listTasks: vi.fn(async () => options.tasks ?? [task()]),
    config: vi.fn(async () => config),
    updateProfiles: vi.fn(async (profiles: GlobalConfig["profiles"]) => {
      config = { profiles, limits: config.limits };
      return config;
    }),
    createTask: vi.fn(async (file) => task({ id: "t-new", name: file.task.name })),
    pauseTask: vi.fn(async () => task({ status: "paused" })),
    resumeTask: vi.fn(async () => task({ status: "running" })),
    cancelTask: vi.fn(async () => task({ status: "cancelled" })),
    deleteTask: vi.fn(async () => undefined),
    reports: vi.fn(async (taskId: string) => ({
      summary: null,
      vulnerabilities: options.reports?.[taskId] ?? [],
    })),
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
  it("aggregates cross-task vulnerabilities and opens the matching report", async () => {
    const api = fakeApi({
      tasks: [task(), task({ id: "t-2", name: "内网评估" })],
      reports: {
        "t-1": [vulnerability()],
        "t-2": [vulnerability({ id: "V2", title: "弱口令", severity: "medium", cvss_score: 5.3 })],
      },
    });
    const onSelectTask = vi.fn();
    render(<HomePage client={api} onSelectTask={onSelectTask} taskPollIntervalMs={1_000_000} />);

    expect(await screen.findByText("SQL 注入")).toBeTruthy();
    expect(await screen.findByText("弱口令")).toBeTruthy();
    expect(api.reports).toHaveBeenCalledWith("t-1");
    expect(api.reports).toHaveBeenCalledWith("t-2");

    fireEvent.change(screen.getByLabelText("严重度"), { target: { value: "high" } });
    expect(screen.queryByText("弱口令")).toBeNull();
    expect(screen.getByText("SQL 注入")).toBeTruthy();

    fireEvent.click(screen.getByText("SQL 注入"));
    expect(onSelectTask).toHaveBeenCalledWith(expect.objectContaining({ id: "t-1" }), {
      view: "reports",
      vulnerabilityId: "V1",
    });
  });

  it("edits and saves global profiles", async () => {
    const api = fakeApi({});
    render(<HomePage client={api} onSelectTask={() => undefined} taskPollIntervalMs={1_000_000} />);

    const profile = await screen.findByRole("region", { name: "Profile 配置" });
    const row = await within(profile).findByRole("group", { name: "Profile fast" });
    fireEvent.change(within(row).getByLabelText("名称"), { target: { value: "deep" } });
    fireEvent.change(within(row).getByLabelText("预算 USD"), { target: { value: "7" } });
    fireEvent.change(within(row).getByLabelText("最大轮次"), { target: { value: "80" } });
    fireEvent.click(within(profile).getByRole("button", { name: "保存 Profile" }));

    await waitFor(() =>
      expect(api.updateProfiles).toHaveBeenCalledWith({
        deep: { budget: { max_usd: 7, max_turns: 80 } },
      }),
    );
    expect(await within(profile).findByText("Profile 已保存")).toBeTruthy();
  });

  it("creates a task using the selected profile defaults", async () => {
    const api = fakeApi({ tasks: [] });
    render(<HomePage client={api} onSelectTask={() => undefined} taskPollIntervalMs={1_000_000} />);

    const create = await screen.findByRole("region", { name: "新建任务" });
    fireEvent.change(within(create).getByLabelText("任务名称"), {
      target: { value: "新评估" },
    });
    fireEvent.change(within(create).getByLabelText("目标"), {
      target: { value: "https://one.example\nhttps://two.example" },
    });
    fireEvent.change(within(create).getByLabelText("模型"), {
      target: { value: "provider/model" },
    });
    fireEvent.change(within(create).getByLabelText("Profile"), { target: { value: "fast" } });

    expect((within(create).getByLabelText("预算 USD") as HTMLInputElement).value).toBe("5");
    expect((within(create).getByLabelText("最多 Agent") as HTMLInputElement).value).toBe("4");

    fireEvent.click(within(create).getByRole("button", { name: "创建任务" }));

    await waitFor(() => expect(api.createTask).toHaveBeenCalledTimes(1));
    expect(api.createTask.mock.calls[0]?.[0]).toEqual({
      version: 1,
      profile: "fast",
      task: {
        name: "新评估",
        targets: ["https://one.example", "https://two.example"],
        mode: "single",
        model: "provider/model",
        budget: { max_usd: 5, max_turns: 40 },
        concurrency: { max_agents: 4, max_sandboxes: 2 },
      },
    });
    expect(await within(create).findByText(/任务「新评估」已创建/)).toBeTruthy();
  });

  it("reports invalid profile rows without saving", async () => {
    const api = fakeApi({});
    render(<HomePage client={api} onSelectTask={() => undefined} taskPollIntervalMs={1_000_000} />);

    const profile = await screen.findByRole("region", { name: "Profile 配置" });
    const row = await within(profile).findByRole("group", { name: "Profile fast" });
    fireEvent.change(within(row).getByLabelText("预算 USD"), { target: { value: "" } });
    fireEvent.click(within(profile).getByRole("button", { name: "保存 Profile" }));

    expect(await within(profile).findByRole("alert")).toHaveProperty(
      "textContent",
      "Profile「fast」的预算字段需同时填写",
    );
    expect(api.updateProfiles).not.toHaveBeenCalled();
  });
});
