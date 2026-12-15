import { describe, expect, it } from "vitest";
import { composePrompt, GRAPH_DISCIPLINE, roleDefinitionFor } from "./prompt-parts.js";

const BASE = {
  systemDescription: "你在评估一个 Web 应用。",
  toolRules: "exec_command 执行一条命令。",
  commRules: "agent 之间通过通信工具交流，详见工具描述。",
  roleDefinition: roleDefinitionFor("task"),
};

describe("composePrompt", () => {
  it("emits the four fixed sections in order", () => {
    const prompt = composePrompt(BASE);
    const order = ["## 系统描述", "## 工具使用规则", "## 角色定义"];
    const positions = order.map((title) => prompt.indexOf(title));
    expect(positions.every((index) => index >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("omits the functional section when it is absent or blank", () => {
    expect(composePrompt(BASE)).not.toContain("## 功能规则");
    expect(composePrompt({ ...BASE, functionalRules: "   " })).not.toContain("## 功能规则");
  });

  it("appends functional rules last", () => {
    const prompt = composePrompt({
      ...BASE,
      functionalRules: "只测 staging 环境。",
    });
    expect(prompt.indexOf("## 功能规则")).toBeGreaterThan(prompt.indexOf("## 角色定义"));
    expect(prompt).toContain("只测 staging 环境。");
  });
});

describe("roleDefinitionFor", () => {
  it("distinguishes the composer and task roles", () => {
    const composer = roleDefinitionFor("composer");
    const task = roleDefinitionFor("task");
    expect(composer).not.toBe(task);
  });

  it("tells the composer not to supervise", () => {
    expect(roleDefinitionFor("composer")).toContain("不监督");
  });

  it("leaves communication semantics to the tool description", () => {
    // 系统提示词不再重复通信契约（request/reply/inform、回执、打断语义）。
    for (const role of ["composer", "task"] as const) {
      const prompt = roleDefinitionFor(role);
      expect(prompt).not.toContain("## 通信规则");
      expect(prompt).not.toContain("inform");
      expect(prompt).not.toContain("reply");
    }
  });

  it("describes both composer canvases without fixing a schedule", () => {
    const composer = roleDefinitionFor("composer");
    expect(composer).toContain("编排图");
    expect(composer).toContain("反馈图");
    // How to build the canvases is the composer's call, so no hard-coded timing rule.
    expect(composer).toContain("自行决定");
  });

  it("tells task agents to decide on their own", () => {
    expect(roleDefinitionFor("task")).toContain("全权代理");
  });
});

describe("GRAPH_DISCIPLINE", () => {
  it("names every agent node type", () => {
    for (const type of ["intent", "suspicion", "action", "verification", "fact", "milestone"]) {
      expect(GRAPH_DISCIPLINE).toContain(type);
    }
  });
});
