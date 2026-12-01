import type { GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { buildCheckpoint, createGraphContextFilter, formatGraphContext } from "./checkpoints.js";
import { graphStatus } from "./graph-tools.js";

function projection(
  nodes: number,
  options: { running?: number; milestone?: boolean } = {},
): GraphProjection {
  const running = options.running ?? 0;
  const list: GraphProjection["nodes"] = Array.from({ length: nodes }, (_value, index) => ({
    id: `N${index + 1}`,
    type: options.milestone && index === nodes - 1 ? "milestone" : "action",
    status: index < running ? "running" : "success",
    title: `节点 ${index + 1} 的标题`,
    lines: [],
    refs: index === 0 ? ["other/N1"] : [],
    significance: null,
    archived: false,
  }));
  const first = list[0];
  if (first !== undefined) list[0] = { ...first, type: "communication" };
  return {
    chain: "root",
    title: "root",
    agent: "tester",
    revision: nodes,
    nodes: list,
    edges: list.slice(1).map((node, index) => ({
      from: `N${index + 1}`,
      to: node.id,
      kind: "success" as const,
      style: "" as const,
    })),
  };
}

describe("formatGraphContext", () => {
  it("renders counts, running nodes, refs, and hints", () => {
    const status = graphStatus(projection(3, { running: 1 }));
    const text = formatGraphContext(status);

    expect(text).toContain("chain: root | revision: 3");
    expect(text).toContain("running: 1");
    expect(text).toContain("当前 running 节点");
    expect(text).toContain("跨 chain 引用");
    expect(text).toContain("other/N1");
    expect(text).toContain("提示");
  });

  it("caps the number of recent nodes", () => {
    const status = graphStatus(projection(10));
    const text = formatGraphContext(status, { maxRecent: 2 });
    const recentSection = text.split("### 最近节点")[1] ?? "";
    expect(recentSection.split("\n").filter((line) => line.startsWith("- N")).length).toBe(2);
  });

  it("enforces the character budget", () => {
    const status = graphStatus(projection(20, { running: 5 }));
    const text = formatGraphContext(status, { maxChars: 220 });
    expect(text.length).toBeLessThanOrEqual(230);
    expect(text).toContain("上下文已截断");
  });

  it("clips long titles", () => {
    const status = graphStatus(projection(2, { running: 2 }));
    const text = formatGraphContext(status, { maxTitleChars: 4 });
    expect(text).toContain("节点 …");
  });
});

describe("buildCheckpoint", () => {
  it("asks the agent to judge whether an action is worth recording", () => {
    const text = buildCheckpoint(graphStatus(projection(1)));
    expect(text).toContain("软提醒");
    expect(text).toContain("是否改变了攻击状态");
    expect(text).toContain("graph_update");
    expect(text).toContain("当前没有 running 节点");
  });

  it("lists unresolved checks before finishing", () => {
    const text = buildCheckpoint(graphStatus(projection(4, { running: 1 })), "before_finish");
    expect(text).toContain("尚无里程碑总结");
    expect(text).toContain("running 节点未收尾");
    expect(text).toContain("不会阻塞");
  });

  it("reports a clean checkpoint when the graph is ready", () => {
    const text = buildCheckpoint(graphStatus(projection(3, { milestone: true })), "phase_switch");
    expect(text).toContain("当前检查未发现问题");
    expect(text).toContain("graph_summary");
  });
});

describe("createGraphContextFilter", () => {
  it("appends context and checkpoint to existing instructions", async () => {
    const filter = createGraphContextFilter(() => projection(2, { running: 1 }));
    const output = await filter({
      modelData: { input: [], instructions: "BASE PROMPT" },
      agent: {} as never,
      context: undefined,
    });

    expect(output.instructions).toContain("BASE PROMPT");
    expect(output.instructions).toContain("当前图上下文");
    expect(output.instructions).toContain("记录检查点");
    expect(output.input).toEqual([]);
  });

  it("marks identity preservation for prepared input items", () => {
    const filter = createGraphContextFilter(() => projection(1));
    expect(filter.preserveInputIdentity).toBe(true);
  });

  it("reflects the latest projection on each call", async () => {
    let nodes = 1;
    const filter = createGraphContextFilter(() =>
      projection(nodes, { running: nodes === 2 ? 1 : 0 }),
    );

    const first = await filter({
      modelData: { input: [], instructions: "" },
      agent: {} as never,
      context: undefined,
    });
    nodes = 2;
    const second = await filter({
      modelData: { input: [], instructions: "" },
      agent: {} as never,
      context: undefined,
    });

    expect(first.instructions).toContain("节点: 1");
    expect(second.instructions).toContain("节点: 2");
    expect(second.instructions).toContain("running: 1");
  });
});
