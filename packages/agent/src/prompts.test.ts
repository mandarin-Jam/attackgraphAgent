import { describe, expect, it } from "vitest";
import {
  buildSystemPrompt,
  buildTaskResumePrompt,
  buildTaskStartPrompt,
  GRAPH_DISCIPLINE,
  PROHIBITIONS,
  RECORDING_RULES,
  SUMMARY_RULES,
} from "./prompts.js";

const base = {
  taskName: "example.com 外部评估",
  targets: ["https://example.com", "10.0.0.0/24"],
  mode: "single" as const,
  chain: "example",
};

describe("buildSystemPrompt", () => {
  it("embeds the task identity and chain", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("example.com 外部评估");
    expect(prompt).toContain("https://example.com");
    expect(prompt).toContain("10.0.0.0/24");
    expect(prompt).toContain("`example`");
    expect(prompt).not.toContain("{chain}");
  });

  it("includes recording, discipline, summary, and prohibition rules", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("## 何时记录");
    expect(prompt).toContain("graph_update");
    expect(prompt).toContain("client_event_id");
    expect(prompt).toContain("graph_summary");
    expect(prompt).toContain("REPORT");
    expect(prompt).toContain("## 禁止项");
    expect(prompt).toContain("不虚构");
  });

  it("adds multi-agent handoff guidance only in multi mode", () => {
    expect(buildSystemPrompt(base)).not.toContain("多 Agent 模式");
    const multi = buildSystemPrompt({ ...base, mode: "multi" });
    expect(multi).toContain("多 Agent 模式");
    expect(multi).toContain("communication + refs");
  });

  it("requires a parent-chain receipt from subagents", () => {
    expect(buildSystemPrompt(base)).not.toContain("跨链回执");
    const subagent = buildSystemPrompt({
      ...base,
      mode: "multi",
      chain: "root.auth",
      parentChain: "root",
    });

    expect(subagent).toContain("跨链回执（强制");
    expect(subagent).toContain("`root`");
    expect(subagent).toContain("graph_link");
    expect(subagent).toContain("没有创建回执节点不得结束任务");
    expect(subagent).not.toContain("你负责协调");
  });

  it("follows the user's language by default and supports an explicit language", () => {
    expect(buildSystemPrompt(base)).toContain("跟随用户当前使用的语言");
    expect(buildSystemPrompt({ ...base, language: "简体中文" })).toContain("使用简体中文");
  });

  it("is deterministic", () => {
    expect(buildSystemPrompt(base)).toBe(buildSystemPrompt(base));
  });

  it("keeps the shared rule sections non-empty", () => {
    for (const section of [GRAPH_DISCIPLINE, RECORDING_RULES, SUMMARY_RULES, PROHIBITIONS]) {
      expect(section.length).toBeGreaterThan(50);
    }
  });
});

const taskPrompt = {
  taskName: "本地 Web CTF",
  targets: ["http://127.0.0.1:8080"],
  capabilities: { http: true, shell: true, processes: true },
};

describe("buildTaskStartPrompt", () => {
  it("lists only the enabled capabilities", () => {
    const prompt = buildTaskStartPrompt(taskPrompt);
    expect(prompt).toContain("http_request");
    expect(prompt).toContain("run_command");
    expect(prompt).toContain("exec_command");

    const httpOnly = buildTaskStartPrompt({
      ...taskPrompt,
      capabilities: { http: true },
    });
    expect(httpOnly).toContain("http_request");
    expect(httpOnly).not.toContain("run_command");
    expect(prompt).toContain("/workspace");
    expect(httpOnly).not.toContain("/workspace");
  });

  it("includes the web CTF workflow and anti-fabrication rule", () => {
    const prompt = buildTaskStartPrompt(taskPrompt);
    expect(prompt).toContain("Web CTF 工作流");
    expect(prompt).toContain("graph_status");
    expect(prompt).toContain("不得猜测或伪造结果");
    expect(prompt).toContain("graph_summary");
  });

  it("includes task-specific context in both prompts", () => {
    const withDescription = {
      ...taskPrompt,
      description: "会话令牌：LEVIT2.example",
    };
    expect(buildTaskStartPrompt(withDescription)).toContain("## 任务说明");
    expect(buildTaskStartPrompt(withDescription)).toContain("LEVIT2.example");
    expect(buildTaskResumePrompt(withDescription)).toContain("LEVIT2.example");
    expect(buildTaskStartPrompt(taskPrompt)).not.toContain("## 任务说明");
  });

  it("resume prompt warns that containers and processes are recreated", () => {
    const prompt = buildTaskResumePrompt(taskPrompt);
    expect(prompt).toContain("不会保留");
    expect(prompt).toContain("事件与报告也会保留");
    expect(prompt).toContain("/workspace 中的文件会保留");
    expect(prompt).toContain("graph_status");
    expect(prompt).toContain("不要重复已记录的步骤");
  });
});
