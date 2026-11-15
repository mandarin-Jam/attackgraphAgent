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

## 架构

```mermaid
flowchart TB
  subgraph HOST["宿主本地后端（Host，仅 loopback；浏览器是客户端）"]
    direction TB
    UI["Web UI / CLI"]
    API["HTTP API + SSE<br/>TaskService / TaskRegistry"]
    AGENT["Agent Loop<br/>@openai/agents<br/>Single / Multi Agent"]
    MODEL["Model Provider<br/>API key 仅宿主"]
    GRAPH["图工具 / 报告工具<br/>graph_add / report_*"]
    CONTROL["Agent 控制工具<br/>create_agent / load_skill"]
    SESSION["动作工具会话<br/>TaskHttpSession / TaskShellSession<br/>Cookie / 重定向"]
    MANAGER["SandboxManager<br/>镜像检查 / 缺失自动拉取 / 预检"]

    subgraph RUN["runs/&lt;task-id&gt;/"]
      direction LR
      STATE["run.json / events.jsonl"]
      AUDIT["http.jsonl"]
      REPORTS["报告产物"]
      WS["workspace/"]
      CFG[".attackgraph/tools.json<br/>操作者写入"]
    end
  end

  IMG["工具集镜像<br/>node + helper + 镜像内 tools.json<br/>内置 stdio MCP 服务器"]

  subgraph BOX["Docker 沙箱容器（每任务，固定 /workspace）"]
    direction TB
    TOOLS["动作工具执行面（Docker exec）<br/>run_command / read_file / write_file<br/>exec_command / read_output / write_stdin / stop_process<br/>port_scan / tcp_request"]
    HTTPH["http-client.mjs<br/>容器内 Node helper"]
    NETH["net-client.mjs<br/>直接 connect / scan / 原始 TCP"]
    BROKER["Tool Broker<br/>启动时读取 manifest<br/>typed JSON 调用"]
    MCP["MCP 服务器（镜像自带）<br/>stdio JSON-RPC<br/>tools/list · tools/call"]
    WORK["/workspace<br/>WORKDIR 固定"]
    LIMITS["每任务独立 bridge 网络<br/>容器直接出网<br/>并发配额"]
  end

  UI --> API --> AGENT
  AGENT --> MODEL
  AGENT --> GRAPH
  AGENT --> CONTROL
  AGENT --> SESSION
  SESSION -->|"Docker exec"| TOOLS
  SESSION -->|"Docker exec + 请求 JSON"| HTTPH
  SESSION -->|"Docker exec + 请求 JSON"| NETH
  SESSION -->|"Docker exec：manifest / tool call / mcp-call"| BROKER
  BROKER -->|"执行声明的工具命令"| TOOLS
  BROKER -->|"stdio JSON-RPC"| MCP
  HTTPH -->|"直接 HTTP(S)"| TARGET["目标"]
  NETH -->|"直接 TCP"| TARGET
  MCP -.->|"容器直接出网（如有出网）"| TARGET
  API --> STATE
  SESSION --> AUDIT
  API --> REPORTS

  CFG -->|"只读 bind mount<br/>/opt/attackgraph/tools.json"| BROKER
  IMG -.->|"镜像内同名文件（无挂载时）"| BROKER
  WS <-->|"bind mount rw"| WORK
  TOOLS --> WORK
  LIMITS --- TOOLS
  MANAGER -.->|"inspect / pull / create"| IMG
  MANAGER -.->|"创建并预检"| BOX
```

当前安全边界：模型密钥只留在宿主；图的证据、事件、报告与请求历史不入容器。动作工具由宿主编排、在容器内执行；每个任务使用独立的非 internal Docker bridge 网络，`http_request`、`port_scan`、`tcp_request` 均由容器内 helper 直接连接目标，经 Docker NAT 出网。目标范围只保留为任务元数据与提示词语义，不再做运行期强制。含工具的运行镜像需提供 `node`（可用 `ATTACKGRAPH_TOOLSET_IMAGE` 指定默认工具镜像）。创建沙箱前会检查镜像：本地缺失时自动 `docker pull`，拉取失败则任务报错，绝不会回退到宿主执行。首次使用沙箱时还会预检 `node`、helper 挂载与 `/workspace` 可写性，不合格直接报错；未配置镜像时不会注册任何动作工具，也不存在宿主侧 HTTP 回退。容器按任务创建与销毁，任务之间不共享容器、工作区或网络。

Tool Broker 与 MCP 的配置属于信任边界：`tools.json` 只能来自镜像（`/opt/attackgraph/tools.json`）或操作者在 `runs/<task-id>/.attackgraph/tools.json` 放置的覆盖文件，后者以只读 bind mount 挂载；Agent 既不在配置的读写路径内，也无法通过 `write_file` 修改只读挂载。容器返回的 manifest 仍会在宿主侧严格校验，工具名冲突、引用未声明服务器或初始化失败都会让任务启动失败。

## 包结构

| 包                     | 职责                                             |
| ---------------------- | ------------------------------------------------ |
| `@attackgraph/shared`  | 类型、zod schema、常量、错误模型                 |
| `@attackgraph/core`    | 事件日志、投影、本体、refs、规则、summary        |
| `@attackgraph/layout`  | elkjs 封装、布局缓存                             |
| `@attackgraph/reports` | 任务总结、漏洞报告、CSV/JSON/SARIF、coverage     |
| `@attackgraph/sandbox` | Docker、shell、文件/进程、每任务网络、工作区挂载 |
| `@attackgraph/agent`   | Agent 运行时、单/多 Agent、工具、提示词          |
| `@attackgraph/server`  | 任务管理、HTTP/SSE、本地后端与漏洞索引           |
| `@attackgraph/ui`      | React + React Flow + 任务控制台                  |
| `@attackgraph/cli`     | `serve` / `task create`                          |

依赖方向以 `IMPLEMENTATION.md` §1 为准，禁止反向或循环依赖。

## 快速开始

```bash
pnpm install
pnpm build
pnpm build:toolset # 可选：构建默认沙箱工具集镜像 attackgraph-toolset:dev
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
    image: attackgraph-toolset:dev
```

启动本地后端并提交任务：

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

`deepseek/deepseek-flash` 使用 Chat Completions 兼容协议。配置了 `task.sandbox.image`（或环境变量 `ATTACKGRAPH_TOOLSET_IMAGE`）时，Agent 获得容器内的全部动作工具：shell/文件/进程、`http_request`、`port_scan` 与 `tcp_request`。每个任务创建独立的非 internal bridge 网络，容器直接出网；镜像内需有 `node`。首次创建容器时会探测镜像，本地不存在则自动拉取（默认超时 10 分钟），拉取失败直接报错。未配置镜像时不注册动作工具，宿主进程不会代为发起任何目标连接。

镜像还可以通过 Tool Broker 声明额外工具。默认读取 `/opt/attackgraph/tools.json`；也可以把同名文件放到 `runs/<task-id>/.attackgraph/tools.json`，任务启动时会只读挂载覆盖：

```json
{
  "version": 1,
  "tools": [
    {
      "name": "nmap_scan",
      "description": "在容器内执行 nmap 并返回 JSON",
      "command": ["node", "/opt/attackgraph/agtools/nmap-scan.mjs"],
      "inputSchema": {
        "type": "object",
        "properties": { "target": { "type": "string" } },
        "required": ["target"]
      },
      "timeoutMs": 120000
    }
  ],
  "mcpServers": []
}
```

工具脚本按 `command + [requestPath, responsePath]` 执行，读取请求 JSON 的 `input` 字段并写入响应 JSON。宿主只读写 JSON 文件，不做 shell 参数拼接；工具名不得与内置工具重名。任务启动时会读取 manifest，任何 manifest/传输失败都会直接让任务启动失败，不会降级。

`mcpServers` 声明运行在容器内的 stdio MCP 服务器；任务启动时 broker 会初始化每个服务器并调用 `tools/list`，把工具以 `<server>__<tool>` 命名空间暴露给模型，调用时转发 `tools/call`。MCP 工具名会规范化为小写字母/数字/下划线，冲突或初始化失败同样使任务启动失败：

```json
{
  "version": 1,
  "tools": [],
  "mcpServers": [
    {
      "name": "recon",
      "command": ["node", "/opt/attackgraph/mcp/recon.mjs"],
      "env": { "RECON_MODE": "safe" },
      "timeoutMs": 120000
    }
  ]
}
```

MCP 服务器必须随镜像提供，broker 不会在运行期下载依赖；其网络出口与其他容器内进程一致，直接从容器出网。

### 工具集镜像

`docker/toolset/` 构建默认工具集镜像 `attackgraph-toolset:dev`：

- 基于固定版本 `ghcr.io/usestrix/strix-sandbox:1.3.0` 的薄层，不重复安装基座已有工具；清空基座 entrypoint，不启动 Caido，也不注入代理环境变量。
- 通过 `/opt/attackgraph/tools.json` 内置 5 个 broker typed 工具：`nmap_scan`、`ffuf_scan`、`nuclei_scan`、`encode_decode`、`dns_lookup`；其余 CLI 工具仍可通过 `run_command` 使用。
- 构建期按 `NUCLEI_TEMPLATES_VERSION` 下载并固化 nuclei 模板，运行期扫描不需要访问 GitHub。
- 内置字典位于 `/opt/attackgraph/wordlists/`；镜像只提供容器工具，不包含 AttackGraph 应用，CLI 与 `serve` 仍在宿主运行。
- 镜像默认用户为 uid 1000 的 `pentester`；若宿主进程不是 uid 1000，bind mount 的 `/workspace` 可能不可写。

```bash
pnpm build:toolset # 构建 attackgraph-toolset:dev
pnpm test:toolset  # --network none 下运行镜像内自检
```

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

AttackGraph 是本地应用，浏览器是它的客户端；后端仅监听 loopback 地址（`127.0.0.1`、`localhost`、`::1`），拒绝 `0.0.0.0` 等对外接口。

| 方法     | 路径                                                  | 说明                                                   |
| -------- | ----------------------------------------------------- | ------------------------------------------------------ |
| `GET`    | `/api/health`                                         | 健康检查                                               |
| `GET`    | `/api/tasks`                                          | 任务列表                                               |
| `POST`   | `/api/tasks`                                          | 创建任务（任务配置 JSON）                              |
| `GET`    | `/api/tasks/:id`                                      | 任务详情                                               |
| `DELETE` | `/api/tasks/:id`                                      | 删除任务、run 目录与索引条目                           |
| `POST`   | `/api/tasks/:id/pause`                                | 暂停                                                   |
| `POST`   | `/api/tasks/:id/resume`                               | 恢复                                                   |
| `POST`   | `/api/tasks/:id/cancel`                               | 取消                                                   |
| `GET`    | `/api/tasks/:id/stream`                               | SSE：状态、图 revision、产物                           |
| `GET`    | `/api/tasks/:id/chains`                               | 画布摘要                                               |
| `GET`    | `/api/tasks/:id/chains/:chain/graph`                  | 图投影                                                 |
| `GET`    | `/api/tasks/:id/chains/:chain/layout`                 | 固化布局                                               |
| `GET`    | `/api/tasks/:id/chains/:chain/svg?rev=N`              | SVG 导出                                               |
| `POST`   | `/api/tasks/:id/chains/:chain/nodes`                  | 新建用户注释节点（`U*`）                               |
| `PUT`    | `/api/tasks/:id/chains/:chain/nodes/:nodeId/position` | 保存节点拖拽位置                                       |
| `GET`    | `/api/tasks/:id/artifacts`                            | 产出物索引                                             |
| `GET`    | `/api/tasks/:id/reports`                              | 任务总结与漏洞列表                                     |
| `GET`    | `/api/vulnerabilities`                                | 漏洞检索（`scope=current` 仅当前工作目录，缺省为全局） |
| `GET`    | `/api/vulnerabilities/stats`                          | 漏洞统计（同样支持 `scope`）                           |
| `GET`    | `/api/vulnerabilities/:uid`                           | 全局漏洞详情                                           |

用户注释节点由操作者创建，统一使用独立的 `note` 类型：在画布中右键任意节点即可新增，创建时绑定被右键的节点（`anchor`），注释卡片落在绑定节点右侧并以实线相连，可拖拽调整位置。注释没有标题、状态和引用，创建时在卡片内编辑内容并显式保存，保存后内容不可再修改；保存后该注释及其绑定节点会在下一轮模型调用时注入当前画布的推理上下文，绑定节点已归档时整条注释跳过。Agent 既不能创建 `note` 或 `U*` 编号，也不能修改这些节点。注释参与自动布局：绑定关系会作为布局边参与 ELK 分层，新注释自动落在绑定节点右侧，避免与已有节点重叠。节点拖拽位置持久化在 `layout/<chain>.user.json`，并在布局响应中覆盖 ELK 坐标，重新布局不会丢失。

错误统一返回 `{ "error": { "code", "message", "details?" } }`；`VALIDATION_ERROR`/`INVALID_CONFIG` 为 400，`NOT_FOUND` 为 404，`CONFLICT`/`INVALID_STATE` 为 409。

## 安全边界

- 本地后端只绑定 loopback；SSE 与 JSON 响应均为 `no-store`。
- 每个任务使用独立的非 internal Docker bridge 网络，容器直接出网；容器是唯一的执行隔离边界。
- 任务目标范围只用于提示词与报告语义，**不再有运行期强制**；Agent 可访问容器网络可达的任意主机。
- 沙箱拒绝 `host` / `container:` 网络模式，避免误配置为共享宿主网络。
- 每个任务的工作区位于 `runs/<task-id>/workspace`，以可写 bind mount 固定挂载到容器 `/workspace`；容器内的默认工作目录始终为 `/workspace`。
- Docker 容器按任务打标签，退出或删除任务时清理；并发受任务、agent、sandbox 三层配额约束。
- `http.jsonl` 记录 `http_request` 的请求历史；不记录 shell、TCP 或 broker 调用。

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
pnpm build:toolset # 构建默认工具集镜像 attackgraph-toolset:dev（可用参数覆盖 tag）
pnpm test:toolset  # 在 --network none 容器内运行工具集自检
```

## 运行期目录

三类存储目标互相独立：

- **任务快照**：当前工作目录下的 `runs/<task-id>/`，是任务数据的唯一真相，删除任务时整目录删除；
- **全局漏洞索引**：`$XDG_DATA_HOME/attackgraph/attackgraph.db`（默认 `~/.local/share/attackgraph/attackgraph.db`，可用 `ATTACKGRAPH_DB_PATH` 或 `--db` 覆盖），只保存可重建的派生数据，用于跨任务/跨工作目录的漏洞检索与统计；
- **全局配置**：`~/.config/attackgraph/config.yaml`，保存可复用的 profile 与全局 limits。

```text
runs/<task-id>/
  run.json                 # 任务记录与状态
  task-spec.json           # 创建时的任务配置（预算/并发/沙箱）
  events.jsonl             # 追加式事件日志（所有画布）
  http.jsonl               # http_request 请求历史
  task_summary.md          # 四段式任务总结
  vulnerabilities.json     # 漏洞列表
  vulnerabilities.csv
  vulnerabilities/*.md     # 单条漏洞报告
  coverage.json
  report.sarif
  layout/<chain>.json      # 固化布局缓存
  layout/<chain>.user.json # 用户节点拖拽位置
```

## 状态

M1–M9 已完成：核心图、布局、本地后端、单/多 Agent、报告、UI、集成与安全加固均已落地。`TaskService` 通过 `TaskExecutor` 直接驱动 Agent 运行时（暂停/恢复/取消、预算、沙箱命令与报告落盘），并通过全局 SQLite 索引提供跨工作目录的漏洞检索；`pnpm test`、`pnpm test:e2e` 与可选的 Docker 集成测试共同作为发布门禁。
