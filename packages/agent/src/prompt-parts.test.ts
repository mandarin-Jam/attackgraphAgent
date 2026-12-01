import { describe, expect, it } from "vitest";
import {
  COMMON_COMM_RULES,
  composePrompt,
  GRAPH_DISCIPLINE,
  roleDefinitionFor,
} from "./prompt-parts.js";

const BASE = {
  systemDescription: "你在评估一个 Web 应用。",
  toolRules: "run_command 执行一条命令。",
  commRules: COMMON_COMM_RULES,
  roleDefinition: roleDefinitionFor("task"),
};

describe("composePrompt", () => {
  it("emits the four fixed sections in order", () => {
    const prompt = composePrompt(BASE);
    const order = ["## 系统描述", "## 工具使用规则", "## 通信规则", "## 角色定义"];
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
  it("separates the three roles", () => {
    const root = roleDefinitionFor("root");
    const task = roleDefinitionFor("task");
    const user = roleDefinitionFor("user");
    expect(new Set([root, task, user]).size).toBe(3);
  });

  it("tells root not to supervise", () => {
    expect(roleDefinitionFor("root")).toContain("不监督");
  });

  it("describes both root canvases without fixing a schedule", () => {
    const root = roleDefinitionFor("root");
    expect(root).toContain("编排图");
    expect(root).toContain("反馈图");
    // How to build the canvases is root's call, so no hard-coded timing rule.
    expect(root).toContain("自行决定");
  });

  it("tells task agents to decide on their own", () => {
    expect(roleDefinitionFor("task")).toContain("全权代理");
  });

  it("keeps the user agent free of execution duties", () => {
    expect(roleDefinitionFor("user")).toContain("不执行任务");
  });
});

describe("GRAPH_DISCIPLINE", () => {
  it("names every agent node type", () => {
    for (const type of ["intent", "suspicion", "action", "verification", "fact", "milestone"]) {
      expect(GRAPH_DISCIPLINE).toContain(type);
    }
  });
});
