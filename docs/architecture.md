# AttackGraph 系统架构

基于当前实现绘制的系统架构图。每个方框对应一个实现层或运行期组件，框内列出该层的关键模块与功能点；箭头表示主要的调用、数据或控制流。

提示词可控功能面与优化索引见 [`prompt-optimization.md`](./prompt-optimization.md)。

![AttackGraph 系统架构](./architecture.png)

## 分层说明

- **接入层**：浏览器工作台与 CLI 共用同一套 HTTP/SSE API；工作台由后端同源托管，首屏不需要单独的 Vite 服务。
- **首次启动**：`bootstrap` 创建 `~/.config/attackgraph/`，复制可编辑技能包，读取 `.env`，并在已配置 API Key 时把默认沙箱镜像写入 `config.yaml` 并拉取。
- **任务编排**：`TaskService` / `TaskRegistry` 管理任务生命周期与运行目录，`AgentTaskExecutor` 启动单/多 Agent 运行时并在终态落盘报告。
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
    HTTP["接入与配置<br/>HTTP API + SSE（仅 loopback）<br/>任务 CRUD · 暂停 / 恢复 / 取消<br/>图 / 布局 / SVG · 报告 · 漏洞检索<br/>同源托管 React 工作台<br/>Bootstrap：~/.config/attackgraph<br/>技能包 · .env · config.yaml"]
    ORCH["任务编排<br/>TaskService · TaskRegistry<br/>创建即启动 · 暂停 / 恢复 / 取消<br/>AgentTaskExecutor · 终态落盘<br/>SSE Hub 实时推送"]
    RUNTIME["Agent 运行时<br/>@openai/agents<br/>Single / Multi Agent · root + subagents<br/>Model Provider（Key 仅宿主）<br/>检查点 · 用量统计 · 注释只读讨论<br/>SkillRegistry 按技能装配"]
    TOOLS["工具面<br/>图：graph_add / update / link<br/>graph_observe / status / summary<br/>报告：create / list / get<br/>协作：create_agent / communicate<br/>动作：run_command / read_file / write_file<br/>exec_command / read_output<br/>write_stdin / stop_process<br/>tools.json 仅注入提示词"]
    DATA["图、报告与索引<br/>events.jsonl 追加日志<br/>→ 投影 chains / nodes / edges / refs<br/>→ elkjs 布局缓存 + 拖拽位置<br/>任务总结 · 漏洞报告<br/>Markdown / CSV / JSON / SARIF / coverage<br/>全局 SQLite 漏洞索引<br/>runs/&lt;task-id&gt;：run / spec / workspace"]
  end

  MODEL["模型 API<br/>DeepSeek / OpenAI<br/>OpenAI-compatible"]
  REGISTRY["镜像仓库<br/>默认 attackgraph-toolset:latest"]
  TARGET["目标网络"]

  subgraph BOX["Docker 沙箱 · 每任务独立容器"]
    SANDBOX["独立非 internal bridge 网络<br/>/workspace 可写 bind mount<br/>nmap · ffuf · nuclei · curl ...<br/>镜像 inspect / pull / 预检"]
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

| 功能                               | 实现位置                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| 任务创建即启动、暂停 / 恢复 / 取消 | `packages/server/src/task-service.ts`、`packages/agent/src/agent-loop.ts`                       |
| 用量统计                           | `packages/agent/src/usage.ts`                                                                   |
| 图记录与实时画布                   | `packages/core/src/event-log.ts`、`packages/core/src/projection.ts`、`packages/ui/src/canvas/`  |
| 布局缓存、拖拽位置与 SVG 导出      | `packages/layout/`、`packages/server/src/http.ts`                                               |
| 任务总结与漏洞报告                 | `packages/reports/`                                                                             |
| 跨任务漏洞检索                     | `packages/server/src/vuln-index.ts`                                                             |
| 单 / 多 Agent 与技能装配           | `packages/agent/src/multi-agent.ts`、`packages/agent/src/skills.ts`                             |
| 沙箱动作工具与工具目录             | `packages/agent/src/shell-tools.ts`、`packages/agent/src/process-tools.ts`、`packages/sandbox/` |
| 首次启动配置与默认镜像拉取         | `packages/cli/src/bootstrap.ts`                                                                 |
| CLI 与内置工作台                   | `packages/cli/src/`、`packages/server/src/static.ts`、`packages/ui/`                            |

## 系统配置

应用没有 UI 配置页，配置来自环境变量、YAML 文件与 CLI 参数。模型密钥等敏感值只放在 `.env`；默认沙箱镜像放在 `config.yaml`，不再从环境变量读取。

### 配置来源与优先级

| 配置层       | 位置                                   | 说明                                                                 |
| ------------ | -------------------------------------- | -------------------------------------------------------------------- |
| 进程环境变量 | 启动 `attackgraph` 的环境              | 优先级最高；已存在的变量不会被任何 `.env` 覆盖                       |
| 项目 `.env`  | `<cwd>/.env`                           | CLI 启动时加载；适合仓库内本地开发凭据                               |
| 全局 `.env`  | `~/.config/attackgraph/.env`           | `serve` 启动时加载；首次启动生成，权限 `600`，保存密钥与模型网关地址 |
| 全局配置     | `~/.config/attackgraph/config.yaml`    | `sandbox.image` 是默认工具集镜像；文件不存在时首次启动自动生成       |
| CLI 参数     | `serve` / `task create` / `index scan` | 覆盖路径、端口等运行参数                                             |
| 任务配置     | `attackgraph-task.yaml`                | 任务模型、说明与沙箱；交互式确认值 > 任务 YAML > 默认值              |

配置目录默认是 `~/.config/attackgraph`（其次 `$XDG_CONFIG_HOME/attackgraph`），可用 `ATTACKGRAPH_CONFIG_DIR` 覆盖。

全局配置示例：

```yaml
sandbox:
  image: attackgraph/attackgraph-toolset:latest
```

删除 `sandbox.image`（或整个文件）表示不使用默认镜像，任务需显式提供 `task.sandbox.image` 才有动作工具。

### 首次启动

`attackgraph serve` 在启动后端前执行一次 bootstrap：

1. 创建配置目录（`0700`）与 `skills/`，并从内置技能包复制可编辑副本；已存在的技能不覆盖。
2. 依次加载 `<cwd>/.env` 与 `~/.config/attackgraph/.env`，不覆盖已有进程环境变量。
3. 没有检测到 `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` 时：TTY 下交互式询问 provider、密钥（输入不回显）、Base URL 与镜像；密钥写入 `.env`，镜像写入 `config.yaml`；非 TTY 只打印提示。
4. 已有密钥但 `config.yaml` 不存在时（包括升级后的首次启动），写入默认镜像 `attackgraph/attackgraph-toolset:latest` 并尝试 `docker pull`。拉取失败不阻止启动，任务执行前会重试。`config.yaml` 已存在但没有 `sandbox.image` 时视为显式关闭沙箱，不会自动补默认镜像。

### 运行环境

| 依赖     | 要求                                                                  |
| -------- | --------------------------------------------------------------------- |
| 操作系统 | Linux x64（发布包约束）                                               |
| Node.js  | `>= 22.13.0`（使用 `node:sqlite`）                                    |
| Docker   | 执行沙箱任务时需要；容器是唯一的命令执行边界                          |
| 模型 API | DeepSeek / OpenAI / OpenAI-compatible，密钥只保留在宿主进程           |
| 沙箱镜像 | 默认 `attackgraph/attackgraph-toolset:latest`，可替换为自建工具集镜像 |

### 环境变量

| 变量                                             | 默认值 / 行为                                                                                      |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `DEEPSEEK_API_KEY` / `OPENAI_API_KEY`            | 模型密钥；按 `task.model` 的 provider 选择，至少配置一个                                           |
| `ATTACKGRAPH_MODEL_BASE_URL` / `OPENAI_BASE_URL` | 模型网关地址；DeepSeek 默认 `https://api.deepseek.com/v1`。工作台按该地址的 `/models` 列出可选模型 |
| `ATTACKGRAPH_CONFIG_DIR`                         | 配置目录，默认 `~/.config/attackgraph`                                                             |
| `ATTACKGRAPH_RUNS_DIR`                           | 任务快照根目录，默认 `./runs`                                                                      |
| `ATTACKGRAPH_DB_PATH`                            | 全局漏洞索引 SQLite 路径                                                                           |
| `ATTACKGRAPH_UI_DIR` / `ATTACKGRAPH_SKILLS_DIR`  | 覆盖前端静态资源 / 技能包目录                                                                      |
| `ATTACKGRAPH_BUNDLED_SKILLS_DIR`                 | 首次启动复制技能的来源目录（发布包内使用）                                                         |
| `ATTACKGRAPH_SERVER_URL`                         | `task create` 提交目标，默认 `http://127.0.0.1:8787`                                               |
| `ATTACKGRAPH_API_URL`                            | 仅开发：Vite 代理目标，默认 `http://127.0.0.1:8787`                                                |

### CLI 参数

| 命令                      | 参数                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------ |
| `attackgraph serve`       | `--port`（默认 `8787`）、`--runs-dir`、`--tools-file`、`--db`、`--ui-dir`、`--skills-dir`、`--no-open` |
| `attackgraph task create` | `--config`（默认 `./attackgraph-task.yaml`）、`--server`、`--yes`                                      |
| `attackgraph index scan`  | `--runs-dir`、`--db`                                                                                   |

后端只监听 loopback（默认 `127.0.0.1`，拒绝 `0.0.0.0` 等对外地址）；工作台与 API 同源，SSE 用于任务状态、图 revision 与产物推送。

### 任务配置

`attackgraph-task.yaml` 使用严格 schema（`version: 1`），主要字段：

| 字段                         | 说明                                                                |
| ---------------------------- | ------------------------------------------------------------------- |
| `task.name` / `task.targets` | 必填；任务名与目标列表                                              |
| `task.mode`                  | `single` / `multi`                                                  |
| `task.model`                 | `deepseek/<model>`、`openai/<model>` 或 `openai-compatible/<model>` |
| `task.description`           | 可选，最多 4000 字符；注入 start / resume 提示词                    |
| `task.sandbox.image`         | 覆盖默认镜像；优先于 `config.yaml` 的 `sandbox.image`               |
| `task.sandbox.env`           | 注入沙箱容器的环境变量                                              |
| `task.sandbox.extra_hosts`   | Docker `--add-host` 条目，例如 `host.docker.internal:host-gateway`  |

### 沙箱与数据路径

- 镜像选择顺序：`task.sandbox.image` > `~/.config/attackgraph/config.yaml` 的 `sandbox.image`。两者都没有时不注册任何动作工具，也不会回退到宿主执行。
- 每个任务使用独立容器、独立非 internal bridge 网络和可写 `/workspace`；`/workspace` 固定为容器工作目录。
- 工具目录来自镜像内 `/opt/attackgraph/tools.json` 或工作目录 `.attackgraph/tools.json`（`--tools-file` 可改）；后者只读挂载到每个任务容器，仅渲染进提示词。镜像默认用户为 uid 1000，宿主 uid 不同时需注意挂载权限。
- 任务快照：`runs/<task-id>/`（`run.json`、`task-spec.json`、`events.jsonl`、报告、`layout/`、`workspace/`）。
- 全局漏洞索引：`$XDG_DATA_HOME/attackgraph/attackgraph.db`，默认 `~/.local/share/attackgraph/attackgraph.db`，可用 `ATTACKGRAPH_DB_PATH` 或 `--db` 覆盖。
- 全局配置与技能：`~/.config/attackgraph/`（`.env`、`config.yaml`、`skills/`）。
