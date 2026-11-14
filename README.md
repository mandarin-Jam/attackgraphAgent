# AttackGraph v1.0

图原生的垂直渗透 Agent（graph-native vertical pentest agent）。Agent 的每一步判断、证据与结论都写入追加式事件日志，再投影为可实时查看、可导出的攻击图。

- 设计冻结与决策：`DESIGN.md` 附录 F（尤其 F.8）
- 实现拆分与工作包：`IMPLEMENTATION.md`
- 旧 Python 行为参照：`legacy/python/`（只读归档，不参与构建）

## 技术栈

- 全栈 TypeScript / Node 22 LTS
- pnpm workspaces（`packages/*`）
- Agent 运行时：`@openai/agents`（TS）
- 布局：Node + 固定版本 `elkjs`，服务端布局缓存
- 前端：React + React Flow（只读交互）
- 校验 / 测试：zod、Vitest、Playwright + axe

## 包结构

| 包                     | 职责                                         |
| ---------------------- | -------------------------------------------- |
| `@attackgraph/shared`  | 类型、zod schema、常量、错误模型             |
| `@attackgraph/core`    | 事件日志、投影、本体、refs、规则、summary    |
| `@attackgraph/layout`  | elkjs 封装、布局缓存                         |
| `@attackgraph/reports` | 任务总结、漏洞报告、CSV/JSON/SARIF、coverage |
| `@attackgraph/sandbox` | Docker、shell、浏览器、范围校验              |
| `@attackgraph/agent`   | Agent 运行时、单/多 Agent、工具、提示词      |
| `@attackgraph/server`  | 任务管理、HTTP/SSE、本地控制面               |
| `@attackgraph/ui`      | React + React Flow + 任务控制台              |
| `@attackgraph/cli`     | `serve` / `task create`                      |

依赖方向以 `IMPLEMENTATION.md` §1 为准，禁止反向或循环依赖。

## 快速开始

```bash
pnpm install
pnpm build
```

创建 `attackgraph-task.yaml`：

```yaml
version: 1
task:
  name: example-assessment
  targets:
    - https://example.com
  mode: single # single | multi
  model: deepseek/deepseek-flash
  budget:
    max_usd: 20
    max_turns: 200
  concurrency:
    max_agents: 4
    max_sandboxes: 2
  sandbox:
    image: ghcr.io/usestrix/strix-sandbox:1.3.0
    resources:
      cpu: "1"
      memory: 1g
```

启动本地控制面并提交任务：

```bash
node packages/cli/dist/main.js serve --port 8787 --runs-dir ./runs
node packages/cli/dist/main.js task create --config ./attackgraph-task.yaml --yes
```

`serve` 内置 Agent 运行时：任务创建后调用 `POST /api/tasks/:id/resume` 即启动单/多 Agent 循环。`task.model` 支持 `deepseek/<model>`、`openai/<model>` 与 `openai-compatible/<model>`。

凭据放在仓库根目录的 `.env`（已被 gitignore，参考 `.env.example`），CLI 启动时自动加载：

```bash
cp .env.example .env
# 编辑 .env，填入自己的 DEEPSEEK_API_KEY（或 OPENAI_API_KEY）
# 自建网关可用 ATTACKGRAPH_MODEL_BASE_URL 覆盖 https://api.deepseek.com/v1
```

`deepseek/deepseek-flash` 使用 Chat Completions 兼容协议。配置了 `task.sandbox.image` 时，Agent 额外获得在隔离容器内执行 `run_command` / `read_file` 的能力。

启动查看器（Vite 默认代理到 `http://127.0.0.1:8787`）：

```bash
pnpm --filter @attackgraph/ui dev
```

全局并发上限与默认配置位于 `~/.config/attackgraph/config.yaml`：

```yaml
profiles: {}
limits:
  max_concurrent_tasks: 2
  max_total_agents: 8
  max_total_sandboxes: 4
```

## HTTP API

服务仅监听 loopback 地址（`127.0.0.1`、`localhost`、`::1`），拒绝 `0.0.0.0` 等对外接口。

| 方法     | 路径                                     | 说明                         |
| -------- | ---------------------------------------- | ---------------------------- |
| `GET`    | `/api/health`                            | 健康检查                     |
| `GET`    | `/api/tasks`                             | 任务列表                     |
| `POST`   | `/api/tasks`                             | 创建任务（任务配置 JSON）    |
| `GET`    | `/api/tasks/:id`                         | 任务详情                     |
| `DELETE` | `/api/tasks/:id?deleteRun=true`          | 删除任务（可选删除 run）     |
| `POST`   | `/api/tasks/:id/pause`                   | 暂停                         |
| `POST`   | `/api/tasks/:id/resume`                  | 恢复                         |
| `POST`   | `/api/tasks/:id/cancel`                  | 取消                         |
| `GET`    | `/api/tasks/:id/stream`                  | SSE：状态、图 revision、产物 |
| `GET`    | `/api/tasks/:id/chains`                  | 画布摘要                     |
| `GET`    | `/api/tasks/:id/chains/:chain/graph`     | 图投影                       |
| `GET`    | `/api/tasks/:id/chains/:chain/layout`    | 固化布局                     |
| `GET`    | `/api/tasks/:id/chains/:chain/svg?rev=N` | SVG 导出                     |
| `GET`    | `/api/tasks/:id/artifacts`               | 产出物索引                   |
| `GET`    | `/api/tasks/:id/reports`                 | 任务总结与漏洞列表           |

错误统一返回 `{ "error": { "code", "message", "details?" } }`；`VALIDATION_ERROR`/`INVALID_CONFIG` 为 400，`NOT_FOUND` 为 404，`CONFLICT`/`INVALID_STATE` 为 409。

## 安全边界

- 控制面只绑定 loopback；SSE 与 JSON 响应均为 `no-store`。
- 任务目标范围（allowlist）同时用于工具调用校验与沙箱网络策略；范围外目标直接拒绝。
- 沙箱默认丢弃全部 capabilities、启用 `no-new-privileges`，并拒绝 `host` / `container:` 网络模式。
- Docker 容器按任务打标签，退出或删除任务时清理；并发受任务、agent、sandbox 三层配额约束。
- 审计日志以 JSONL 追加，记录每次范围判定（允许/拒绝）与浏览器重定向检查。

## 开发命令

```bash
pnpm install
pnpm build        # tsc -b（按 project references 增量构建）
pnpm typecheck    # tsc -b
pnpm lint         # biome check .
pnpm lint:fix
pnpm test         # vitest run
pnpm test:coverage
pnpm test:e2e     # 构建后运行 Playwright（含 axe 可访问性检查）
pnpm test:docker  # 可选：本机 Docker 沙箱集成测试（需要 alpine 镜像或指定 ATTACKGRAPH_DOCKER_IMAGE）
```

## 运行期目录

```text
runs/<task-id>/
  run.json                 # 任务记录与状态
  task-spec.json           # 创建时的任务配置（预算/并发/沙箱）
  events.jsonl             # 追加式事件日志（所有画布）
  audit.jsonl              # 沙箱与范围判定审计（使用沙箱时）
  task_summary.md          # 四段式任务总结
  vulnerabilities.json     # 漏洞列表
  vulnerabilities.csv
  vulnerabilities/*.md     # 单条漏洞报告
  coverage.json
  report.sarif
  layout/<chain>.json      # 固化布局缓存
```

## 状态

M1–M9 已完成：核心图、布局、服务、单/多 Agent、报告、UI、集成与安全加固均已落地。服务端 `TaskService` 通过 `TaskExecutor` 直接驱动 Agent 运行时（暂停/恢复/取消、预算、沙箱命令与报告落盘），`pnpm test`、`pnpm test:e2e` 与可选的 Docker 集成测试共同作为发布门禁。
