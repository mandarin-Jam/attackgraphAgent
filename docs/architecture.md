# AttackGraph 系统架构

基于当前实现绘制的系统架构图。每个方框对应一个实现层或运行期组件，框内列出该层的关键模块与功能点；箭头表示主要的调用、数据或控制流。

![AttackGraph 系统架构](./architecture.png)

## 分层说明

- **接入层**：浏览器工作台与 CLI 共用同一套 HTTP/SSE API；工作台由后端同源托管，首屏不需要单独的 Vite 服务。
- **首次启动**：`bootstrap` 创建 `~/.config/attackgraph/`，复制可编辑技能包，读取 `.env`，并在已配置 API Key 时写入、拉取默认沙箱镜像。
- **任务编排**：`TaskService` / `TaskRegistry` 管理任务生命周期与运行目录，准入控制负责预算与并发配额，`AgentTaskExecutor` 启动单/多 Agent 运行时并在终态落盘报告。
- **Agent 运行时**：模型密钥只留在宿主；root agent 通过 `create_agent` 按技能装配 subagent，`communicate` 负责跨 Agent 通信，检查点把当前图上下文注入每次模型调用。
- **工具面**：图工具写入追加式事件日志；报告工具生成漏洞报告；动作工具通过 Docker exec 在容器内执行命令、读写文件和维护进程。`tools.json` 只作为提示词目录，不映射成 typed 工具。
- **图与产物**：事件日志经投影得到 chains/nodes/edges，布局由固定版本 elkjs 计算并缓存；终态生成任务总结、漏洞报告、CSV/JSON/SARIF 与 coverage，并写入全局 SQLite 漏洞索引。
- **沙箱边界**：每个任务使用独立容器、独立非 internal bridge 网络和可写 `/workspace`；目标网络动作全部在容器内发起。

## 可直接编辑的 Mermaid 源

```mermaid
%%{init: {"theme":"base","themeVariables":{"fontSize":"15px","primaryColor":"#eff6ff","primaryBorderColor":"#60a5fa","primaryTextColor":"#0f172a","lineColor":"#64748b"},"flowchart":{"nodeSpacing":36,"rankSpacing":42,"curve":"basis","htmlLabels":true,"wrappingWidth":380,"subGraphTitleMargin":{"top":12,"bottom":12}}}}%%
flowchart TB
  BROWSER["浏览器工作台<br/>任务列表 · 创建任务<br/>攻击图画布 · 漏洞检索 · 文档"]
  CLI["CLI<br/>serve · task create<br/>index scan"]

  subgraph APP["AttackGraph 本地应用 · 单 Node.js 进程 · 仅监听 loopback"]
    HTTP["接入与配置<br/>HTTP API + SSE（仅 loopback）<br/>任务 CRUD · 暂停 / 恢复 / 取消<br/>图 / 布局 / SVG · 报告 · 漏洞检索<br/>同源托管 React 工作台<br/>Bootstrap：~/.config/attackgraph<br/>技能包 · .env · 默认镜像"]
    ORCH["任务编排<br/>TaskService · TaskRegistry<br/>创建即启动 · 暂停 / 恢复 / 取消<br/>准入与配额（任务 / Agent / 沙箱）<br/>AgentTaskExecutor · 终态落盘<br/>SSE Hub 实时推送"]
    RUNTIME["Agent 运行时<br/>@openai/agents<br/>Single / Multi Agent · root + subagents<br/>Model Provider（Key 仅宿主）<br/>检查点 · 预算 · 注释只读讨论<br/>SkillRegistry 按技能装配"]
    TOOLS["工具面<br/>图：graph_add / update / link<br/>graph_observe / status / summary<br/>报告：create / list / get<br/>协作：create_agent / communicate<br/>动作：run_command / read_file / write_file<br/>exec_command / read_output<br/>write_stdin / stop_process<br/>tools.json 仅注入提示词"]
    DATA["图、报告与索引<br/>events.jsonl 追加日志<br/>→ 投影 chains / nodes / edges / refs<br/>→ elkjs 布局缓存 + 拖拽位置<br/>任务总结 · 漏洞报告<br/>Markdown / CSV / JSON / SARIF / coverage<br/>全局 SQLite 漏洞索引<br/>runs/&lt;task-id&gt;：run / spec / workspace"]
  end

  MODEL["模型 API<br/>DeepSeek / OpenAI<br/>OpenAI-compatible"]
  REGISTRY["镜像仓库<br/>默认 strix-sandbox:1.3.0"]
  TARGET["目标网络"]

  subgraph BOX["Docker 沙箱 · 每任务独立容器"]
    SANDBOX["独立非 internal bridge 网络<br/>/workspace 可写 bind mount<br/>nmap · ffuf · nuclei · curl ...<br/>镜像 inspect / pull / 预检 · 配额"]
  end

  BROWSER -->|"HTTP + SSE"| HTTP
  CLI -->|"serve / task create"| HTTP
  CLI -.->|"index scan"| DATA
  HTTP --> ORCH
  ORCH --> RUNTIME
  RUNTIME --> TOOLS
  TOOLS --> DATA
  RUNTIME <-->|"模型调用"| MODEL
  TOOLS -->|"Docker exec<br/>命令 / 文件 / 进程"| SANDBOX
  REGISTRY -.->|"本地缺失时 docker pull"| SANDBOX
  SANDBOX -->|"直接 HTTP(S) / TCP"| TARGET
  DATA -.->|"投影 / 布局 / 报告 / 索引"| HTTP

  classDef ext fill:#f8fafc,stroke:#94a3b8,color:#0f172a,stroke-width:1.2px;
  classDef access fill:#e8f1ff,stroke:#3b82f6,color:#0f172a;
  classDef orch fill:#e8f7ee,stroke:#16a34a,color:#0f172a;
  classDef runtime fill:#fff4e5,stroke:#f59e0b,color:#0f172a;
  classDef tools fill:#f3e8ff,stroke:#9333ea,color:#0f172a;
  classDef data fill:#eef2f5,stroke:#64748b,color:#0f172a;
  classDef box fill:#ffe8e8,stroke:#dc2626,color:#0f172a;

  class BROWSER,CLI,MODEL,REGISTRY,TARGET ext;
  class HTTP access;
  class ORCH orch;
  class RUNTIME runtime;
  class TOOLS tools;
  class DATA data;
  class SANDBOX box;
```

## 功能点对照

| 功能                               | 实现位置                                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| 任务创建即启动、暂停 / 恢复 / 取消 | `packages/server/src/task-service.ts`、`packages/agent/src/agent-loop.ts`                           |
| 预算与并发配额                     | `packages/agent/src/budget.ts`、`packages/sandbox/src/quota.ts`、`packages/server/src/admission.ts` |
| 图记录与实时画布                   | `packages/core/src/event-log.ts`、`packages/core/src/projection.ts`、`packages/ui/src/canvas/`      |
| 布局缓存、拖拽位置与 SVG 导出      | `packages/layout/`、`packages/server/src/http.ts`                                                   |
| 任务总结与漏洞报告                 | `packages/reports/`                                                                                 |
| 跨任务漏洞检索                     | `packages/server/src/vuln-index.ts`                                                                 |
| 单 / 多 Agent 与技能装配           | `packages/agent/src/multi-agent.ts`、`packages/agent/src/skills.ts`                                 |
| 沙箱动作工具与工具目录             | `packages/agent/src/shell-tools.ts`、`packages/agent/src/process-tools.ts`、`packages/sandbox/`     |
| 首次启动配置与默认镜像拉取         | `packages/cli/src/bootstrap.ts`                                                                     |
| CLI 与内置工作台                   | `packages/cli/src/`、`packages/server/src/static.ts`、`packages/ui/`                                |
