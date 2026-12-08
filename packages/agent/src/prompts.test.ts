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
    expect(prompt).toContain("里程碑");
    expect(prompt).toContain("## 禁止项");
    expect(prompt).toContain("不虚构");
  });

  it("lists MCP tools when provided", () => {
    const withMcp = {
      ...base,
      mcpTools: [{ name: "files_read_file", description: "[files] Read a file" }],
    };
    const prompt = buildSystemPrompt(withMcp);
    expect(prompt).toContain("## MCP 工具");
    expect(prompt).toContain("`files_read_file`");
    expect(buildSystemPrompt(base)).not.toContain("## MCP 工具");
  });

  it("lets the root choose orchestration by task nature and user instruction", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("多 Agent 编排（按任务性质决定）");
    expect(prompt).toContain("优先服从用户指令");
    expect(prompt).toContain("不要把“多 Agent”本身当作目标");
    expect(prompt).not.toContain("本任务默认是多 Agent");
    expect(prompt).toContain("communication + refs");
  });

  it("requires running-first progress updates", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("进度可见性");
    expect(prompt).toContain("running 先行");
    expect(prompt).toContain("连续两次工具调用没有更新图");
    expect(prompt).toContain("不要预判结果");
  });

  it("lists the concrete node types and makes operator instructions top priority", () => {
    const prompt = buildSystemPrompt(base);
    for (const type of [
      "intent",
      "suspicion",
      "action",
      "verification",
      "fact",
      "milestone",
      "communication",
    ]) {
      expect(prompt).toContain(`\`${type}\``);
    }
    expect(prompt).not.toContain("`note`（");
    expect(prompt).toContain("操作者转交的通信是最高优先级指令");
    expect(prompt).toContain("回复 user");
  });

  it("requires a parent-chain receipt from subagents", () => {
    expect(buildSystemPrompt(base)).not.toContain("跨链回执");
    const subagent = buildSystemPrompt({
      ...base,
      chain: "root.auth",
      parentChain: "root",
    });

    expect(subagent).toContain("跨链回执（强制");
    expect(subagent).toContain("`root`");
    expect(subagent).toContain("graph_link");
    expect(subagent).toContain("没有创建回执节点不得结束任务");
    expect(subagent).not.toContain("你负责协调");
  });

  it("shows the root skill catalog without the skill body", () => {
    const prompt = buildSystemPrompt({
      ...base,
      skillCatalog: [{ name: "web-recon", description: "侦察" }],
    });
    expect(prompt).toContain("可用技能");
    expect(prompt).toContain("`web-recon`");
    expect(prompt).toContain("skill 参数可选");
    expect(prompt).not.toContain("## 技能：web-recon");
  });

  it("keeps generic subagents available when no skills are installed", () => {
    const prompt = buildSystemPrompt({ ...base, skillCatalog: [] });
    expect(prompt).toContain("仍可创建不指定 skill 的通用 subagent");
    expect(prompt).not.toContain("不要调用 create_agent");
  });

  it("injects the skill body only for subagents", () => {
    const skill = {
      name: "web-recon",
      description: "侦察",
      body: "先读取首页。",
      tools: ["exec_command"],
    };
    const root = buildSystemPrompt({ ...base, skillCatalog: [skill] });
    expect(root).not.toContain("先读取首页。");

    const subagent = buildSystemPrompt({
      ...base,
      chain: "root.recon",
      parentChain: "root",
      skill,
    });
    expect(subagent).toContain("## 技能：web-recon");
    expect(subagent).toContain("先读取首页。");
    expect(subagent).toContain("推荐工具（语义建议，不限制其他可用工具）：exec_command");
    expect(subagent).toContain("没有 create_agent");
    expect(subagent).not.toContain("create_agent：派生");
    expect(subagent).not.toContain("可用技能（create_agent 可选装配）");
  });

  it("renders the image tool catalog as exec_command guidance", () => {
    const prompt = buildSystemPrompt({
      ...base,
      toolCatalog: [
        { name: "nmap", description: "端口与服务扫描" },
        { name: "jq", description: "JSON 过滤" },
      ],
    });
    expect(prompt).toContain("## 镜像工具（通过 exec_command 调用）");
    expect(prompt).toContain("`nmap`：端口与服务扫描");
    expect(prompt).toContain("`jq`：JSON 过滤");
    expect(buildSystemPrompt(base)).not.toContain("## 镜像工具");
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
  capabilities: { shell: true, processes: true },
};

describe("buildTaskStartPrompt", () => {
  it("lists only the enabled capabilities", () => {
    const prompt = buildTaskStartPrompt(taskPrompt);
    expect(prompt).toContain("exec_command");
    expect(prompt).toContain("nmap、ffuf、nuclei");

    const shellOnly = buildTaskStartPrompt({
      ...taskPrompt,
      capabilities: { shell: true },
    });
    expect(shellOnly).toContain("exec_command");
    expect(shellOnly).not.toContain("长任务与交互式工具");
    expect(prompt).toContain("/workspace");
  });

  it("includes the web CTF workflow and anti-fabrication rule", () => {
    const prompt = buildTaskStartPrompt(taskPrompt);
    expect(prompt).toContain("Web CTF 工作流");
    expect(prompt).toContain("编排：先判断任务性质与用户指令");
    expect(prompt).toContain("简单或强依赖的任务可由 root 直接执行");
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

  it("lists staged attachments with their container paths", () => {
    const withFiles = {
      ...taskPrompt,
      attachments: [
        { name: "payload.txt", containerPath: "/workspace/attachments/payload.txt", bytes: 2048 },
        { name: "dump.bin", containerPath: "/workspace/attachments/dump.bin" },
      ],
    };
    const prompt = buildTaskStartPrompt(withFiles);
    expect(prompt).toContain("## 附件");
    expect(prompt).toContain("`/workspace/attachments/payload.txt`（2.0 KB）");
    expect(prompt).toContain("`/workspace/attachments/dump.bin`");
    expect(buildTaskResumePrompt(withFiles)).toContain("/workspace/attachments/payload.txt");
    expect(buildTaskStartPrompt(taskPrompt)).not.toContain("## 附件");
  });

  it("resume prompt warns that containers and processes are recreated", () => {
    const prompt = buildTaskResumePrompt(taskPrompt);
    expect(prompt).toContain("不会保留");
    expect(prompt).toContain("事件与报告也会保留");
    expect(prompt).toContain("/workspace 中的文件会保留");
    expect(prompt).toContain("graph_status");
    expect(prompt).toContain("按任务性质和用户指令决定");
    expect(prompt).toContain("不要重复已记录的步骤");
  });
});
