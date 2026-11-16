# AttackGraph v1.0 实现拆分（TypeScript）

> 依据：`DESIGN.md` 附录 F（v1.0 方向与设计冻结）。
> 本文是实现工作分解，不是设计稿；与设计冲突时以 `DESIGN.md` F.8 的冻结决策为准。
> 当前 Python 版保持冻结、仅作行为参考；v1.0 全部在 TypeScript 中重写。

## 0. 固定前提

- 垂直渗透 Agent，不做通用 Agent；
- 全栈 TypeScript；Node 22 LTS；
- Agent 运行时：`@openai/agents`（TS），参考 Strix 实现；
- 沙箱：自研 Docker（dockerode）；
- 布局：Node + 固定版本 `elkjs`，服务端按 revision 布局并缓存；
- 前端：React + React Flow，只读交互；
- 服务形态：常驻服务 + 任务，不是 CLI 会话；
- 不保留 MCP / stdio 桥 / 对外写入面；
- 不保留 Python 运行时，也不保留 Python 黄金输出生成器；
- 记录策略：软提醒，Agent 先判断“是否记录”，再决定“记录什么”。

## 1. 仓库与包结构

```text
/
  package.json                 # pnpm workspace root
  pnpm-workspace.yaml
  tsconfig.base.json
  biome.json
  IMPLEMENTATION.md
  packages/
    shared/                    # 类型、zod schema、常量、错误模型
    core/                      # 事件日志、投影、本体、refs、规则、summary
    layout/                    # elkjs 封装、布局缓存、布局类型
    reports/                   # 任务总结、漏洞报告、CSV/JSON/SARIF、coverage
    sandbox/                   # Docker、shell、浏览器、范围校验
    agent/                     # @openai/agents 运行时、单/多 Agent、工具、提示词
    server/                    # 任务管理、HTTP/SSE、本地后端、漏洞索引
    ui/                        # React + React Flow + 任务控制台
    cli/                       # serve / task create
  runs/                        # 运行期产出（gitignore）
  legacy/python/               # 最终归档旧实现（M9 迁移；当前先留在原位）
```

依赖方向（禁止反向/循环）：

```text
shared ← core ← layout
shared ← core ← reports
shared ← core ← sandbox
shared ← core ← agent ← sandbox / reports
shared ← core ← server ← (agent, layout, reports)
shared ← server ← cli
shared ← ui (仅共享契约类型 + HTTP/SSE；不 import server 实现)
```

实现约束：

- `core` 不依赖 Node/Docker/React/模型 SDK，纯函数可单测；
- `layout` 不依赖 Agent/UI；
- `agent` 不依赖 `server`（由 `server` 调用 Agent）；
- `ui` 不直接读磁盘/事件日志，只经本地 API；
- `cli` 只是本地后端与任务创建客户端，不直接写 run 目录。

## 2. 契约与数据模型

### 2.1 Task

```ts
type TaskState = "pending" | "running" | "paused" | "completed" | "cancelled";
type PauseReason = "user" | "restart";
type TaskOutcome = "success" | "partial" | "error";

interface TaskRecord {
  id: string;
  name: string;
  targets: string[];
  mode: "single" | "multi";
  model: string;
  status: TaskState;
  pauseReason?: PauseReason;
  outcome?: TaskOutcome;
  errorSummary?: string;
  createdAt: string;
  endedAt?: string;
  configPath?: string;
  runDir: string;
  chains: string[]; // root + subagent canvases
}
```

- Task 是服务层对象，不写进图的 chain 元数据；
- 每个 Task 至少一个 root chain；multi 模式可有子 agent chains；
- `pending → running → paused|completed|cancelled`；`paused → running|cancelled`；
- 服务重启：`running` → `paused` + `pause_reason=restart`，不自动续跑。

### 2.2 Canvas / Chain

- chain = 一张任务画布；multi 模式下每个子 agent 一个 chain；
- chain 元数据：`chain`、`title`、`agent`、`revision`；
- 不引入 owner/parent/closed/活动时间。

### 2.3 Node / Edge / Refs

```ts
interface Node {
  id: string;
  type: NodeType;
  status: NodeStatus;
  title: string;
  lines: string[];
  refs: string[]; // 仅 communication；chain 或 chain/node（Task 内）
  significance: Significance | null;
  archived: boolean;
}

interface Edge {
  from: string;
  to: string;
  kind: NodeStatus;
  label: string;
  style: "" | "dashed";
}
```

- 类型/状态枚举沿用 DESIGN §5；
- refs 在**同一 Task 内**解析（跨 Task 引用不在 v1.0 范围）；
- edge 只允许同一 chain 内。

### 2.4 Event Log

- 每个 Task 一份 `events.jsonl`（含 chain 字段），Task 内单写者、单调 seq；
- 事件 op：`chain.create`、`node.add`、`node.update`、`node.archive`、`edge.add`、`milestone.add`、`observe`；
- `graph_summary` 由服务/API 组合 `node.add` + `edge.add`，不新增事件类型；
- 新字段必须可选、回放可缺省；未知 op 回放时跳过并记 warning；
- 投影不变量：节点 id 唯一、edge 端点存在、refs 格式合法且仅 communication、refs 指向 Task 内 chain/node（可为悬空，状态中标记）。

### 2.5 Task 配置（YAML）

- 任务文件：工作目录 `attackgraph-task.yaml`（可被 `--config` 覆盖）；
- profile 不允许内联；profile 定义在 `~/.config/attackgraph/config.yaml`；
- 优先级：CLI 交互值 > 任务 YAML > profile > 全局默认。

```yaml
version: 1
profile: web-external
task:
  name: "example.com 外部评估"
  targets: ["https://example.com"]
  mode: single
  model: "provider/model"
  budget: { max_usd: 20, max_turns: 200 }
  concurrency: { max_agents: 4, max_sandboxes: 2 }
  sandbox:
    image: "attackgraph/pentest:latest"
```

```yaml
# ~/.config/attackgraph/config.yaml
profiles:
  web-external:
    budget: { max_usd: 20, max_turns: 200 }
    concurrency: { max_agents: 4, max_sandboxes: 2 }
limits:
  max_concurrent_tasks: 2
  max_total_agents: 8
  max_total_sandboxes: 4
```

### 2.6 产出物目录

```text
runs/<task-id>/
  run.json
  events.jsonl
  layout/<chain>.json
  task_summary.md
  vulnerabilities/<vuln-id>.md
  vulnerabilities.json
  vulnerabilities.csv
  coverage.json
  report.sarif
```

三类存储目标：

- `runs/<task-id>/`（当前工作目录）：任务快照与唯一真相，删除任务时整目录删除；
- `$XDG_DATA_HOME/attackgraph/attackgraph.db`：派生漏洞索引，支持跨任务/跨工作目录检索，可由 run 目录重建；
- `~/.config/attackgraph/config.yaml`：profile 与全局 limits。

## 3. 接口契约

### 3.1 本地 HTTP API（仅 loopback）

| Method | Path                                    | 用途                                                                                    |
| ------ | --------------------------------------- | --------------------------------------------------------------------------------------- |
| GET    | `/api/health`                           | 服务健康                                                                                |
| POST   | `/api/tasks`                            | 创建任务（CLI/UI 用；body 为配置）                                                      |
| GET    | `/api/tasks`                            | 任务列表                                                                                |
| GET    | `/api/tasks/:id`                        | 任务详情                                                                                |
| POST   | `/api/tasks/:id/pause`                  | 暂停（`pause_reason=user`）                                                             |
| POST   | `/api/tasks/:id/resume`                 | 恢复                                                                                    |
| POST   | `/api/tasks/:id/cancel`                 | 取消                                                                                    |
| DELETE | `/api/tasks/:id`                        | 删除任务、run 目录与索引条目                                                            |
| GET    | `/api/tasks/:id/chains`                 | 画布列表                                                                                |
| GET    | `/api/tasks/:id/chains/:chain/graph`    | 当前投影                                                                                |
| GET    | `/api/tasks/:id/chains/:chain/layout`   | `layout.json`                                                                           |
| GET    | `/api/tasks/:id/chains/:chain/svg?rev=` | 确定性 SVG                                                                              |
| GET    | `/api/tasks/:id/artifacts`              | 产出物索引                                                                              |
| GET    | `/api/tasks/:id/reports`                | 任务总结 + 漏洞列表                                                                     |
| GET    | `/api/tasks/:id/stream`                 | SSE：任务状态/图 revision/产出物                                                        |
| GET    | `/api/vulnerabilities`                  | 漏洞检索（q/severity/taskId/runDir/scope/limit/offset；scope=current 仅限当前工作目录） |
| GET    | `/api/vulnerabilities/stats`            | 漏洞统计与任务归属（scope=current 仅限当前工作目录）                                    |
| GET    | `/api/vulnerabilities/:uid`             | 单条全局漏洞详情                                                                        |

### 3.2 SSE 事件

```text
event: task.status      data: { id, status, pauseReason?, outcome? }
event: graph.revision   data: { chain, revision }
event: artifact.ready   data: { kind, path }
```

### 3.3 CLI

```bash
attackgraph serve [--port 8787] [--config ~/.config/attackgraph/config.yaml] [--db <path>]
attackgraph task create [--config ./attackgraph-task.yaml]
attackgraph index scan [--runs-dir ./runs] [--db <path>]
```

- `task create` 只做交互式配置确认，不提供其他任务管理命令；
- `index scan` 把一个工作目录的 run 快照导入全局漏洞索引；
- 后端未启动时给出明确提示；
- 交互值覆盖 YAML；最终展示完整配置摘要后确认并提交。

### 3.4 Agent 内部工具（非 MCP）

| 工具                          | 用途                          |
| ----------------------------- | ----------------------------- |
| `graph_add` / `graph_update`  | 节点/边记录与状态推进         |
| `graph_summary`               | 任务总结（REPORT + 前沿边）   |
| `graph_link`                  | 创建 communication + refs     |
| `report_create_vulnerability` | 提交漏洞报告                  |
| `report_list` / `report_get`  | 查看已提交发现                |
| `coverage_update`             | 覆盖与 needs_follow_up        |
| `finish_task`                 | 收尾任务（总结/报告门禁提示） |
| `sandbox_shell`               | 沙箱命令与文件工具            |

## 4. 工作包（WBS）

### 4.1 基础设施（INF）

| ID    | 任务                                                      | 交付         | 依赖  |
| ----- | --------------------------------------------------------- | ------------ | ----- |
| INF-1 | pnpm workspace、tsconfig、biome、CI 骨架                  | 根配置、脚本 | —     |
| INF-2 | `shared`：枚举、zod schema、错误类型、Task/Node/Edge 类型 | 包 + 单测    | INF-1 |
| INF-3 | 契约文档生成与类型检查（HTTP/SSE/事件）                   | 类型测试     | INF-2 |
| INF-4 | 测试基线：Vitest、Playwright、黄金文件目录                | 测试脚手架   | INF-1 |

### 4.2 核心（CORE）

| ID     | 任务                                         | 交付       | 依赖      |
| ------ | -------------------------------------------- | ---------- | --------- |
| CORE-1 | 事件封套/校验/JSONL 序列化                   | 读写与回放 | INF-2     |
| CORE-2 | 投影：chain/node/edge/milestone/refs         | 纯函数投影 | CORE-1    |
| CORE-3 | Task 内多 chain、refs 解析、悬空标记         | 投影扩展   | CORE-2    |
| CORE-4 | 规则引擎（YAML、命中/去重/stop/max_matches） | 规则包     | CORE-2    |
| CORE-5 | summary 组合（REPORT + 前沿边）              | API        | CORE-2    |
| CORE-6 | 回放/损坏容错/旧格式兼容                     | 测试       | CORE-1..5 |
| CORE-7 | 黄金测试（含 Python 行为用例移植）           | 测试       | CORE-2..6 |

### 4.3 布局（LAY）

| ID    | 任务                                   | 交付           | 依赖     |
| ----- | -------------------------------------- | -------------- | -------- |
| LAY-1 | elkjs worker 封装、固定版本锁定        | `layout()` API | INF-2    |
| LAY-2 | 节点测量/宽度表、ELK 输入构建          | 输入适配       | LAY-1    |
| LAY-3 | 旧坐标 hints、半交互布局、全量重排策略 | 增量布局       | LAY-1    |
| LAY-4 | `layout.json` 缓存与 revision 失效     | 缓存层         | LAY-1    |
| LAY-5 | 确定性 SVG 渲染（TS）                  | SVG 导出       | LAY-2    |
| LAY-6 | 黄金布局/哈希测试、性能基准            | 测试           | LAY-1..5 |

### 4.4 服务与任务（SVC）

| ID    | 任务                                         | 交付      | 依赖                |
| ----- | -------------------------------------------- | --------- | ------------------- |
| SVC-1 | Task registry、状态机、run 目录              | 服务核心  | INF-2               |
| SVC-2 | 事件单写者、seq、SSE 推送                    | 写入/通知 | CORE-1, SVC-1       |
| SVC-3 | 本地 HTTP API（§3.1）                        | API       | SVC-1, LAY-4, RPT-1 |
| SVC-4 | 启动/停止/重启恢复（running→paused/restart） | 生命周期  | SVC-1..3            |
| SVC-5 | 并发上限/预算/资源配额执行                   | 准入控制  | SVC-1, AGT-1        |
| SVC-6 | 删除任务（run 目录 + 索引条目）与产出物索引  | 任务管理  | SVC-3               |
| SVC-7 | 契约测试（HTTP/SSE/错误码）                  | 测试      | SVC-3               |

### 4.5 Agent 运行时（AGT）

| ID    | 任务                                                        | 交付        | 依赖          |
| ----- | ----------------------------------------------------------- | ----------- | ------------- |
| AGT-1 | `@openai/agents` 初始化、模型 provider、预算/轮次           | Agent 骨架  | INF-2         |
| AGT-2 | 系统提示词（绘图纪律/记录判定/总结/禁止项）                 | prompt 模块 | AGT-1, CORE-5 |
| AGT-3 | 图工具（graph_add/update/summary/link）                     | 工具集      | CORE-2..5     |
| AGT-4 | 记录检查点（软提醒）与上下文注入                            | 中间件      | AGT-2, CORE-3 |
| AGT-5 | 单 Agent 任务循环 + 暂停/恢复/取消检查点                    | 运行时      | AGT-1..4      |
| AGT-6 | 多 Agent：create_agent、每个 subagent 独立 chain、refs 交接 | 编排        | AGT-5         |
| AGT-7 | 报告工具（create/list/get）                                 | 工具集      | RPT-2         |
| AGT-8 | 假模型集成测试（无真实 API 调用）                           | 测试        | AGT-1..7      |

### 4.6 沙箱（SBX）

| ID    | 任务                               | 交付     | 依赖         |
| ----- | ---------------------------------- | -------- | ------------ |
| SBX-1 | Docker 容器生命周期、清理          | 沙箱核心 | INF-2        |
| SBX-2 | shell 工具、工作目录、文件回传     | 动作能力 | SBX-1        |
| SBX-3 | 浏览器工具（Playwright）可选       | 动作能力 | SBX-1        |
| SBX-4 | 每任务独立 bridge 网络、直接出网   | 沙箱网络 | SBX-1..3     |
| SBX-5 | 每任务/每 agent 并发上限与全局配额 | 并发     | SBX-1, SVC-5 |
| SBX-6 | 沙箱集成测试（本地镜像）           | 测试     | SBX-1..5     |

### 4.7 报告与产出物（RPT）

| ID    | 任务                           | 交付     | 依赖     |
| ----- | ------------------------------ | -------- | -------- |
| RPT-1 | 产出物目录、原子写、run.json   | 存储     | INF-2    |
| RPT-2 | 漏洞报告 schema/校验（全字段） | 报告模型 | INF-2    |
| RPT-3 | CVSS 计算、严重度、去重        | 评分     | RPT-2    |
| RPT-4 | Markdown/CSV/JSON 输出         | 渲染     | RPT-2..3 |
| RPT-5 | SARIF 与 coverage 输出         | 交付格式 | RPT-4    |
| RPT-6 | 任务总结四段式（生成与落盘）   | 总结     | RPT-1    |
| RPT-7 | 报告黄金测试、CSV 注入防护     | 测试     | RPT-4..6 |

### 4.8 前端（UI）

| ID   | 任务                                               | 交付     | 依赖         |
| ---- | -------------------------------------------------- | -------- | ------------ |
| UI-1 | React/Vite 骨架、API/SSE 客户端                    | 应用骨架 | INF-2        |
| UI-2 | 任务控制台：列表/状态/暂停/恢复/取消/删除          | 页面     | SVC-3        |
| UI-3 | 任务详情：画布列表 + 多画布窗格                    | 页面     | UI-1, SVC-3  |
| UI-4 | React Flow 只读画布：自定义节点、缩放/筛选/搜索    | 画布     | UI-3, LAY-4  |
| UI-5 | 交互：总览↔画布转移、refs 定位、节点内容纯文本复制 | 行为     | UI-4         |
| UI-6 | 报告/产出物查看（任务总结、漏洞列表/详情）         | 页面     | RPT-4, SVC-3 |
| UI-7 | 实时更新：SSE + transition 动画 + 断线重连         | 行为     | UI-4, SVC-2  |
| UI-8 | Playwright e2e、可访问性检查                       | 测试     | UI-1..7      |

### 4.9 CLI（CLI）

| ID    | 任务                                             | 交付 | 依赖     |
| ----- | ------------------------------------------------ | ---- | -------- |
| CLI-1 | `serve`：启动服务、健康检查、日志                | 命令 | SVC-3    |
| CLI-2 | `task create`：交互式配置、读取 YAML、优先级合并 | 命令 | INF-2    |
| CLI-3 | 配置 schema 校验与人类可读错误                   | 命令 | INF-2    |
| CLI-4 | 服务未启动/端口占用/权限错误处理                 | 命令 | CLI-1    |
| CLI-5 | CLI 快照测试                                     | 测试 | CLI-1..4 |

### 4.10 集成与验收（INT）

| ID    | 任务                                                   | 交付 | 依赖         |
| ----- | ------------------------------------------------------ | ---- | ------------ |
| INT-1 | 端到端：CLI 创建任务 → Agent 记录 → 布局 → UI 实时更新 | e2e  | 全部         |
| INT-2 | 多 Agent：root + 2 subagents，独立画布 + refs          | e2e  | AGT-6        |
| INT-3 | 重启：运行中任务 → paused/restart，已完成只读          | e2e  | SVC-4        |
| INT-4 | 报告：flag/漏洞 → 报告产物 → UI 查看 → SARIF           | e2e  | RPT, UI-6    |
| INT-5 | 确定性：同输入 SVG/layout 哈希一致                     | 测试 | LAY-5        |
| INT-6 | 安全：非 loopback 拒绝、范围外目标拒绝、沙箱隔离       | 测试 | SBX-4, SVC-3 |
| INT-7 | 性能：200 节点内布局/更新时延 < 1s（sans 模型）        | 基准 | LAY-6, UI-7  |

## 5. 里程碑

| 里程碑                      | 范围                                | 退出标准                                                              |
| --------------------------- | ----------------------------------- | --------------------------------------------------------------------- |
| **M0 基础设施**             | INF-1..4                            | workspace 可构建、类型检查、测试可跑                                  |
| **M1 Core**                 | CORE-1..7                           | 事件回放、投影、规则、summary 单测/黄金测试通过                       |
| **M2 Layout**               | LAY-1..6                            | 200 节点布局可缓存；SVG 逐字节稳定；交叉明显减少                      |
| **M3 Service + Task + CLI** | SVC-1..4, RPT-1, CLI-1..4           | CLI serve/task create；任务状态机；SSE；重启语义                      |
| **M4 单 Agent**             | AGT-1..5, SBX-1..2                  | 假模型下完成一次任务并实时写图；沙箱 shell                            |
| **M5 多 Agent**             | AGT-6, SBX-5                        | root + 2 subagents、独立画布、refs、并发上限                          |
| **M6 报告**                 | RPT-2..7, AGT-7..8                  | 全字段漏洞报告 + 总结 + CSV/JSON/SARIF + coverage；Agent 报告工具可用 |
| **M7 前端**                 | UI-1..8                             | 任务控制台 + 多画布 + 只读交互 + 报告查看                             |
| **M8 集成/硬化**            | INT-1..7, SVC-5..7, SBX-3..4, SBX-6 | 端到端、安全、性能、重启、浏览器/范围/沙箱测试                        |
| **M9 收尾**                 | 文档、legacy 归档、发布             | 旧 Python 归档到 `legacy/python`；v1.0 可运行                         |

## 6. 测试策略

- **Core**：属性测试（随机事件序列 replay 一致）、不变量、损坏行/旧格式、refs 悬空；
- **Layout**：黄金节点坐标 + SVG 哈希；ELK 版本锁定；旧坐标 hints 的稳定性；
- **Server**：HTTP/SSE 契约、状态机、并发写、重启恢复；
- **Agent**：假模型驱动工具循环；提示词快照；记录检查点不产生无限循环；
- **Sandbox**：镜像内 shell/网络；每任务网络；清理；
- **Reports**：全字段渲染、CVSS、去重、CSV 公式注入、SARIF；
- **UI**：Playwright 任务控制台/多画布/引用跳转/复制；可访问性；
- **Determinism**：同 revision 的 layout/SVG 逐字节一致；
- **Security**：loopback、独立任务网络、无 MCP/对外写入面。

## 7. 风险与缓解

| 风险                           | 缓解                                                       |
| ------------------------------ | ---------------------------------------------------------- |
| `@openai/agents` TS 版本迭代快 | 锁版本；Agent 逻辑与 SDK 隔离；假模型测试                  |
| ELK 增量布局不稳定/节点跳动    | 旧坐标 hints；结构指纹；动画；全量重排仅显式               |
| 全栈重写周期长                 | 按 M0–M9 分里程碑，每步可验收；Python 仅作行为参考         |
| Docker 逃逸/范围外访问         | 独立镜像与任务网络；容器是唯一隔离边界（无运行期范围强制） |
| 多 Agent token 成本            | 默认单 Agent；显式开启；max_agents/预算/全局配额           |
| 实时更新抖动                   | 秒级批量、防抖、缓存、transition                           |
| 报告字段多、质量不稳定         | 全字段 schema + 必填校验 + 模板/提示词；黄金报告样例       |
| 版权                           | 项目级 `THIRD_PARTY_NOTICES.md`；独立实现；复用即保留许可  |

## 8. 第一批 ticket（可直接开工）

1. **INF-1**：pnpm workspace + tsconfig + biome + Vitest。
2. **INF-2**：`shared` 类型/zod（Task/Node/Edge/Event/Config）。
3. **CORE-1**：事件封套与 JSONL 读写。
4. **CORE-2**：投影纯函数（最小可用：chain/node/edge）。
5. **LAY-1**：elkjs worker 封装 + 一个 20 节点样例坐标输出。
6. **SVC-1**：Task registry + run 目录 + 状态机。
7. **CLI-1/CLI-2**：`serve` 与交互式 `task create` 骨架（先接 mock）。
8. **RPT-1**：run 目录与 `run.json` 原子写。
9. **UI-1**：React/Vite/React Flow 空画布 + API 客户端。
10. **AGT-1/AGT-2**：`@openai/agents` 初始化 + 系统提示词骨架。

## 9. 实现阶段仍需确认的细节

- `@openai/agents` 的 TS 版本与 provider 适配（OpenAI-compatible / 其他）；
- ELK 的具体 node placement / edge routing 选项与确定性验证；
- ~~Docker 镜像基线~~（已提供基于 `ghcr.io/usestrix/strix-sandbox:1.3.0` 的薄封装，发布镜像为 `attackgraph/attackgraph-toolset:latest`，本地开发标签 `attackgraph-toolset:dev`，含构建、发布与离线冒烟脚本）；网络策略已定为每任务独立非 internal bridge；浏览器工具的引入时机仍待确认；
- 任务总结/漏洞报告的最终模板与必填字段校验强度；
- ~~UI 任务删除的交互确认文案与默认值~~（已定：删除任务即删除 run 目录与索引条目）；
- refs 暂定只解析**同一 Task 内**的 chain/node；跨 Task 引用不在 v1.0 范围。
