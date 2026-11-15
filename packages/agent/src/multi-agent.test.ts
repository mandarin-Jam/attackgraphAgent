import { EventLog, type NewEventInput, projectEvents } from "@attackgraph/core";
import type { GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import type { GraphAppendOutcome, GraphToolStore } from "./graph-tools.js";
import {
  CREATE_AGENT_TOOL,
  MultiAgentCoordinator,
  type SubAgentExecutionContext,
  type SubAgentExecutor,
  type SubAgentOutcome,
} from "./multi-agent.js";

class MemoryStore implements GraphToolStore {
  readonly chain: string;
  readonly agent: string;
  private readonly log: EventLog;

  constructor(chain = "root", agent = "lead") {
    this.chain = chain;
    this.agent = agent;
    this.log = new EventLog({ chain, agent });
  }

  projection(): GraphProjection {
    return projectEvents(this.log.getEvents(), { chain: this.chain, agent: this.agent });
  }

  async append(inputs: readonly NewEventInput[]): Promise<GraphAppendOutcome> {
    const result = this.log.append(inputs);
    return { revision: result.revision, duplicates: result.duplicates };
  }
}

class FakeExecutor implements SubAgentExecutor {
  readonly contexts: SubAgentExecutionContext[] = [];
  private readonly handler: (context: SubAgentExecutionContext) => Promise<SubAgentOutcome>;

  constructor(handler: (context: SubAgentExecutionContext) => Promise<SubAgentOutcome>) {
    this.handler = handler;
  }

  run(context: SubAgentExecutionContext): Promise<SubAgentOutcome> {
    this.contexts.push(context);
    return this.handler(context);
  }
}

function setup(handler: (context: SubAgentExecutionContext) => Promise<SubAgentOutcome>) {
  const store = new MemoryStore();
  const executor = new FakeExecutor(handler);
  const coordinator = new MultiAgentCoordinator({
    parentStore: store,
    executor,
    maxAgents: 2,
    now: () => new Date("2026-05-06T07:08:09.000Z"),
  });
  return { store, executor, coordinator };
}

describe("MultiAgentCoordinator", () => {
  it("runs a subagent on a derived chain and links the result", async () => {
    const { store, executor, coordinator } = setup(async (context) => ({
      status: "completed",
      output: "发现 443",
      refs: [`${context.chain}/N1`],
    }));

    const record = await coordinator.create({ name: "Recon Agent", task: "扫描目标" });

    expect(record).toMatchObject({
      id: "sub-1",
      name: "Recon Agent",
      chain: "root.recon-agent",
      status: "completed",
      output: "发现 443",
      refs: ["root.recon-agent", "root.recon-agent/N1"],
      createdAt: "2026-05-06T07:08:09.000Z",
      completedAt: "2026-05-06T07:08:09.000Z",
    });
    expect(executor.contexts[0]).toMatchObject({
      chain: "root.recon-agent",
      agent: "Recon Agent",
      parent: { chain: "root", agent: "lead" },
      task: "扫描目标",
    });

    const projection = store.projection();
    expect(projection.nodes).toHaveLength(1);
    expect(projection.nodes[0]).toMatchObject({
      type: "communication",
      status: "success",
      refs: ["root.recon-agent", "root.recon-agent/N1"],
    });
    expect(projection.nodes[0]?.lines).toContain("结果：发现 443");
    expect(coordinator.list()).toHaveLength(1);
  });

  it("honors an explicit chain and rejects a reused one", async () => {
    const { coordinator } = setup(async () => ({ status: "completed" }));

    const record = await coordinator.create({
      name: "web",
      task: "任务",
      chain: "recon-web",
    });
    expect(record.chain).toBe("recon-web");

    await expect(
      coordinator.create({ name: "web2", task: "任务", chain: "recon-web" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      coordinator.create({ name: "root", task: "任务", chain: "root" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("rejects an invalid explicit chain", async () => {
    const { coordinator } = setup(async () => ({ status: "completed" }));
    await expect(
      coordinator.create({ name: "x", task: "任务", chain: "bad chain" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("derives unique chains for duplicate names", async () => {
    const { coordinator } = setup(async () => ({ status: "completed" }));
    const first = await coordinator.create({ name: "recon", task: "a" });
    const second = await coordinator.create({ name: "recon", task: "b" });

    expect(first.chain).toBe("root.recon");
    expect(second.chain).toBe("root.recon-2");
  });

  it("rejects work beyond the concurrent agent limit", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { coordinator } = setup(async () => {
      await gate;
      return { status: "completed" };
    });

    const first = coordinator.create({ name: "a", task: "1" });
    const second = coordinator.create({ name: "b", task: "2" });
    await expect(coordinator.create({ name: "c", task: "3" })).rejects.toMatchObject({
      code: "AGENT_ERROR",
      message: expect.stringContaining("上限"),
    });

    release?.();
    await Promise.all([first, second]);
    expect(coordinator.activeCount()).toBe(0);
  });

  it("records a failed subagent and rethrows the error", async () => {
    const { store, coordinator } = setup(async () => {
      throw new Error("模型不可用");
    });

    await expect(coordinator.create({ name: "recon", task: "扫描" })).rejects.toThrow("模型不可用");

    const node = store.projection().nodes[0];
    expect(node).toMatchObject({ type: "communication", status: "fail" });
    expect(node?.lines).toContain("错误：模型不可用");
    expect(coordinator.list()[0]).toMatchObject({ status: "error", error: "模型不可用" });
  });

  it("maps paused subagents to a partial communication node", async () => {
    const { store, coordinator } = setup(async () => ({
      status: "paused",
      output: "已暂停",
      serializedState: "state-1",
    }));

    const record = await coordinator.create({ name: "recon", task: "扫描" });

    expect(record.status).toBe("paused");
    expect(store.projection().nodes[0]).toMatchObject({ status: "partial" });
  });

  it("rejects empty names and tasks", async () => {
    const { coordinator } = setup(async () => ({ status: "completed" }));
    await expect(coordinator.create({ name: " ", task: "x" })).rejects.toThrow(/名称/);
    await expect(coordinator.create({ name: "x", task: " " })).rejects.toThrow(/任务/);
  });

  it("requires a known skill when a catalog is configured", async () => {
    const store = new MemoryStore();
    const executor = new FakeExecutor(async (context) => ({
      status: "completed",
      refs: [`${context.chain}/N1`],
    }));
    const skills = {
      list: () => [{ name: "web-recon", description: "侦察" }],
      get: (name: string) =>
        name === "web-recon"
          ? { name, description: "侦察", body: "先看首页", tools: ["http_request"] }
          : undefined,
      require: (name: string) => {
        if (name !== "web-recon") throw new Error(`unknown ${name}`);
        return { name, description: "侦察", body: "先看首页", tools: ["http_request"] };
      },
    };
    const coordinator = new MultiAgentCoordinator({ parentStore: store, executor, skills });

    await expect(coordinator.create({ name: "recon", task: "扫描" })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("skill"),
    });

    const record = await coordinator.create({
      name: "recon",
      task: "扫描",
      skill: "web-recon",
    });
    expect(record.status).toBe("completed");
    expect(executor.contexts[0]?.skill).toMatchObject({
      name: "web-recon",
      body: "先看首页",
    });
  });

  it("exposes a create_agent tool", () => {
    const { coordinator } = setup(async () => ({ status: "completed" }));
    const definition = coordinator.tool();
    expect(definition.name).toBe(CREATE_AGENT_TOOL);
    expect(definition.description).toContain("subagent");
    expect(typeof definition.parameters).toBe("object");
  });
});
