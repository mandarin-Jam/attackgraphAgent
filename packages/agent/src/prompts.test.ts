import { describe, expect, it } from "vitest";
import {
  buildSystemPrompt,
  buildTaskResumePrompt,
  buildTaskStartPrompt,
  composeSections,
  GRAPH_DISCIPLINE,
  PROHIBITIONS,
  RECORDING_RULES,
  ROUND_PROTOCOL,
} from "./prompts.js";

const base = {
  taskName: "example.com 外部评估",
  targets: ["https://example.com", "10.0.0.0/24"],
  chain: "example",
  mailbox: true,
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

  it("includes recording, discipline, and prohibition rules", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("## 何时记录");
    expect(prompt).toContain("graph_update");
    expect(prompt).toContain("client_event_id");
    expect(prompt).toContain("## 禁止项");
    expect(prompt).toContain("不虚构");
    // 总结章节已移除。
    expect(prompt).not.toContain("## 任务总结与阶段软检查");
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

  it("lets the composer choose orchestration by task nature and user instruction", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("多 Agent 编排（按任务性质决定）");
    expect(prompt).toContain("优先服从用户指令");
    expect(prompt).toContain("不要把“多 Agent”本身当作目标");
    expect(prompt).not.toContain("本任务默认是多 Agent");
    expect(prompt).toContain("communication + refs");
  });

  it("drops progress-visibility rules and orders node sections before discipline", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).not.toContain("进度可见性");
    // 绘图纪律中的 running-first 仍保留。
    expect(prompt).toContain("running 先行");

    // 顺序：节点类型 → 节点状态 → 绘图纪律 → 何时记录。
    const typeAt = prompt.indexOf("## 节点类型");
    const statusAt = prompt.indexOf("## 节点状态");
    const disciplineAt = prompt.indexOf("## 绘图纪律");
    const recordingAt = prompt.indexOf("## 何时记录");
    expect(typeAt).toBeGreaterThanOrEqual(0);
    expect(typeAt).toBeLessThan(statusAt);
    expect(statusAt).toBeLessThan(disciplineAt);
    expect(disciplineAt).toBeLessThan(recordingAt);
  });

  it("decides update-vs-add with one tree instead of mandatory per-round maintenance", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("## 更新还是新建");
    // 判定树的关键分支：同一语义 update，新语义 add，无新信息不动图。
    expect(prompt).toContain("同一语义单元的过程推进改 status");
    expect(prompt).toContain("本轮不动图");
    expect(prompt).toContain("图维护不是义务");
    // 旧的“每轮强制维护”表述已删除，避免与判定树冲突。
    expect(prompt).not.toContain("强制图维护");
    expect(prompt).not.toContain("每轮固定流程");
  });

  it("gates success on the goal, not on having made progress", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("## 完成判定");
    // 部分完成必须 partial 并保留 running，不能用 success 收尾。
    expect(prompt).toContain("已得 6 / 目标 10 → partial");
    expect(prompt).toContain('不得因"有进展"就报 success');
    expect(prompt).toContain("保留一个 running 的 intent");
    // “下一步将会……”不能当作完成。
    expect(prompt).toContain('只在对话里说"下一步我会……"不算完成');
  });

  it("answers the operator in chat before touching the graph", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("## 对话与图是两条独立输出");
    expect(prompt).toContain("只更新图 ≠ 答复操作者");
    expect(prompt).toContain("回答期间不要新建 running 节点");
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

  it("omits the cross-chain receipt mandate (UI handles parent/child navigation)", () => {
    expect(buildSystemPrompt(base)).not.toContain("跨链回执");
    const taskAgent = buildSystemPrompt({
      ...base,
      chain: "composer.auth",
      composerChain: "composer",
    });

    // 子 Agent 边界仍在，但不再强制回执。
    expect(taskAgent).toContain("子 Agent 边界");
    expect(taskAgent).not.toContain("跨链回执");
    expect(taskAgent).not.toContain("没有创建回执节点不得结束任务");
  });

  it("shows the composer skill catalog without the skill body", () => {
    const prompt = buildSystemPrompt({
      ...base,
      skillCatalog: [{ name: "web-recon", description: "侦察" }],
    });
    expect(prompt).toContain("可用技能");
    expect(prompt).toContain("`web-recon`");
    expect(prompt).toContain("skill 参数可选");
    expect(prompt).not.toContain("## 技能：web-recon");
  });

  it("keeps generic taskAgents available when no skills are installed", () => {
    const prompt = buildSystemPrompt({ ...base, skillCatalog: [] });
    expect(prompt).toContain("仍可创建不指定 skill 的通用 task agent");
    expect(prompt).not.toContain("不要调用 create_agent");
  });

  it("injects the skill body only for taskAgents", () => {
    const skill = {
      name: "web-recon",
      description: "侦察",
      body: "先读取首页。",
      tools: ["exec_command"],
    };
    const composer = buildSystemPrompt({ ...base, skillCatalog: [skill] });
    expect(composer).not.toContain("先读取首页。");

    const taskAgent = buildSystemPrompt({
      ...base,
      chain: "composer.recon",
      composerChain: "composer",
      skill,
    });
    expect(taskAgent).toContain("## 技能：web-recon");
    expect(taskAgent).toContain("先读取首页。");
    expect(taskAgent).toContain("推荐工具（语义建议，不限制其他可用工具）：exec_command");
    expect(taskAgent).toContain("没有 create_agent");
    expect(taskAgent).not.toContain("create_agent：派生");
    expect(taskAgent).not.toContain("可用技能（create_agent 可选装配）");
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

  it("omits the duplicated tool-usage section (tool descriptions live on the tools)", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).not.toContain("## 工具使用");
    // 沙箱/镜像工具与 MCP 工具仍由提示词描述（运行时动态，工具定义不自带）。
    const withSandbox = buildSystemPrompt({
      ...base,
      toolCatalog: [{ name: "nmap", description: "端口与服务扫描" }],
      mcpTools: [{ name: "files_read_file", description: "[files] Read a file" }],
    });
    expect(withSandbox).toContain("## 镜像工具（通过 exec_command 调用）");
    expect(withSandbox).toContain("## MCP 工具");
  });

  it("mentions the three ref-usage rules in the graph discipline", () => {
    expect(GRAPH_DISCIPLINE).toContain("communication 节点引用通信双方");
    expect(GRAPH_DISCIPLINE).toContain("intent 节点引用参照过信息的事实节点");
    expect(GRAPH_DISCIPLINE).toContain("verification 节点引用对应的意图节点");
  });

  it("keeps the shared rule sections non-empty", () => {
    for (const section of [GRAPH_DISCIPLINE, ROUND_PROTOCOL, RECORDING_RULES, PROHIBITIONS]) {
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

  it("omits the removed Web CTF playbook and points to the system flow", () => {
    const prompt = buildTaskStartPrompt(taskPrompt);
    // Web CTF 工作流已移除。
    expect(prompt).not.toContain("Web CTF 工作流");
    expect(prompt).not.toContain("编排：先判断任务性质与用户指令");
    // 图更新判定属于系统层，任务提示词只引用而不重复。
    expect(prompt).toContain("更新还是新建");
    expect(prompt).not.toContain("先创建 running 的 intent");
    // 编排意图仍通过 flow-pointer 传达。
    expect(prompt).toContain("create_agent 分派");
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
    expect(prompt).toContain("按任务性质和用户指令决定");
    expect(prompt).toContain("不要重复已记录的步骤");
    // (D) 判定树引用系统层，不再内联 graph_status 步骤。
    expect(prompt).toContain("更新还是新建");
  });

  it("tells a waiting task to answer the operator before acting", () => {
    const prompt = buildTaskResumePrompt({ ...taskPrompt, awaitingInstruction: true });
    expect(prompt).toContain("等待状态，不会自行推进");
    expect(prompt).toContain("第一件事是回答操作者");
    // 纯提问不得推进任务，也不得为回答而新建节点。
    expect(prompt).toContain("不要推进任务");
    expect(prompt).not.toContain("按任务性质和用户指令决定");
    // 普通暂停/重启恢复仍沿用原措辞。
    expect(buildTaskResumePrompt(taskPrompt)).not.toContain("等待状态，不会自行推进");
  });
});

describe("composeSections", () => {
  it("joins non-empty sections in order, dropping blanks", () => {
    const text = composeSections([
      { id: "a", body: "## A\nfirst" },
      { id: "b", body: "   " },
      { id: "c", body: "## C\nthird" },
    ]);
    expect(text).toBe("## A\nfirst\n\n## C\nthird");
  });
});
