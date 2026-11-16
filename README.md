# AttackGraph v1.0

图原生的垂直渗透 Agent（graph-native vertical pentest agent）。Agent 的每一步判断、证据与结论都写入追加式事件日志，再投影为可实时查看、可导出的攻击图。

- 设计冻结与决策：`DESIGN.md` 附录 F（尤其 F.8）
- 实现拆分与工作包：`IMPLEMENTATION.md`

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
    SESSION["动作工具会话<br/>TaskShellSession<br/>命令 / 进程"]
    MANAGER["SandboxManager<br/>镜像检查 / 缺失自动拉取 / 预检"]

    subgraph RUN["runs/&lt;task-id&gt;/"]
      direction LR
      STATE["run.json / events.jsonl"]
      REPORTS["报告产物"]
      WS["workspace/"]
    end

    CFG[".attackgraph/tools.json<br/>工作目录级，操作者写入"]
  end

  IMG["工具集镜像<br/>CLI + 镜像内 tools.json"]

  subgraph BOX["Docker 沙箱容器（每任务，固定 /workspace）"]
    direction TB
    TOOLS["动作工具执行面（Docker exec）<br/>run_command / read_file / write_file<br/>exec_command / read_output / write_stdin / stop_process"]
    CATALOG["工具目录 /opt/attackgraph/tools.json<br/>宿主读取并校验<br/>仅展示，不执行"]
    WORK["/workspace<br/>WORKDIR 固定"]
    LIMITS["每任务独立 bridge 网络<br/>容器直接出网<br/>并发配额"]
  end

  UI --> API --> AGENT
  AGENT --> MODEL
  AGENT --> GRAPH
  AGENT --> CONTROL
  AGENT --> SESSION
  SESSION -->|"Docker exec：命令 / 文件 / 进程"| TOOLS
  SESSION -->|"Docker exec：cat tools.json"| CATALOG
  CATALOG -.->|"name / description / usage<br/>渲染进系统提示词"| AGENT
  TOOLS -->|"curl / nmap / nuclei 等，直接 HTTP(S) / TCP"| TARGET["目标"]
  API --> STATE
  API --> REPORTS

  CFG -->|"只读 bind mount 覆盖"| CATALOG
  IMG -.->|"镜像内默认目录"| CATALOG
  WS <-->|"bind mount rw"| WORK
  TOOLS --> WORK
  LIMITS --- TOOLS
  MANAGER -.->|"inspect / pull / create"| IMG
  MANAGER -.->|"创建并预检"| BOX
```

当前安全边界：模型密钥只留在宿主；图的证据、事件与报告不入容器。动作工具由宿主编排、在容器内执行；每个任务使用独立的非 internal Docker bridge 网络，网络动作由容器内的 `run_command` 直接连接目标（curl / nmap / nuclei 等由模型组合命令行），经 Docker NAT 出网。目标范围只保留为任务元数据与提示词语义，不再做运行期强制。创建沙箱前会检查镜像：本地缺失时自动 `docker pull`，拉取失败则任务报错，绝不会回退到宿主执行。首次使用沙箱时还会预检 `/workspace` 可写性，不合格直接报错；未配置镜像时不会注册任何动作工具，也不存在宿主侧 HTTP 回退。容器按任务创建与销毁，任务之间不共享容器、工作区或网络。

工具目录属于信任边界：`tools.json` 只能来自镜像（`/opt/attackgraph/tools.json`）或操作者在应用工作目录放置的覆盖文件（默认 `.attackgraph/tools.json`，可用 `--tools-file` 指定），后者以只读 bind mount 挂载到每个任务容器；Agent 既不在配置的读写路径内，也无法通过 `write_file` 修改只读挂载。覆盖文件是工作目录级别的，对所有任务生效，不是任务级配置。宿主读取目录后严格校验版本、工具名与字段，非法目录会让任务启动失败。目录只描述镜像内 CLI（名称、说明、用法示例），不会映射成宿主可调用的 typed 工具，也不会执行其中任何命令；模型通过 `run_command` 自行组合调用。容器内不提供 MCP 桥接：工具随任务容器起停，没有跨调用状态。

## 包结构

| 包                     | 职责                                               |
| ---------------------- | -------------------------------------------------- |
| `@attackgraph/shared`  | 类型、zod schema、常量、错误模型                   |
| `@attackgraph/core`    | 事件日志、投影、本体、refs、规则、summary          |
| `@attackgraph/layout`  | elkjs 封装、布局缓存                               |
| `@attackgraph/reports` | 任务总结、漏洞报告、CSV/JSON/SARIF、coverage       |
| `@attackgraph/sandbox` | Docker、shell、文件/进程、每任务网络、工作区挂载   |
| `@attackgraph/agent`   | Agent 运行时、单/多 Agent、工具、提示词            |
| `@attackgraph/server`  | 任务管理、HTTP/SSE、本地后端与漏洞索引             |
| `@attackgraph/ui`      | React + React Flow + 任务控制台                    |
| `@attackgraph/cli`     | `serve` / `task create`                            |
| `@attackgraph/release` | 发布包构建：单文件 bundle + UI/skills + `npm pack` |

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
  sandbox:
    image: attackgraph-toolset:dev
```

启动本地后端并提交任务：

```bash
node packages/cli/dist/main.js serve --port 8787 --runs-dir ./runs
node packages/cli/dist/main.js task create --config ./attackgraph-task.yaml --yes
```

`serve` 启动时会创建 runs 根目录；`POST /api/tasks` 创建任务后立即启动单/多 Agent 循环，不再需要单独的启动步骤；`resume` 只用于恢复已暂停的任务。`task.model` 支持 `deepseek/<model>`、`openai/<model>` 与 `openai-compatible/<model>`。`serve` 同时同源提供构建好的前端，默认在终端为 TTY 时自动打开浏览器；`--no-open` 可关闭。

### 全局安装（发布包）

```bash
pnpm package                      # 构建 UI + 后端 bundle，产出 packages/release/dist/attackgraph-<version>.tgz
npm install -g packages/release/dist/attackgraph-0.1.0.tgz
attackgraph serve                 # 首次启动完成配置，随后自动打开工作台
```

发布包要求 Linux x64 与 Node.js >= 22.13.0。首次启动会：

1. 创建 `~/.config/attackgraph/`（可用 `ATTACKGRAPH_CONFIG_DIR` 覆盖）；
2. 将内置技能包复制到 `~/.config/attackgraph/skills/`，之后可直接编辑，已存在的技能不会被覆盖；
3. 交互式配置模型 API Key（终端不回显）与 Base URL，写入 `~/.config/attackgraph/.env`（权限 600）；沙箱镜像写入 `~/.config/attackgraph/config.yaml`；
4. 配置了 API Key 但 `config.yaml` 不存在时（包括升级后的首次启动），写入默认镜像 `attackgraph/attackgraph-toolset:latest` 并尝试拉取。拉取失败不会阻止启动，任务执行前仍会重试。

之后的密钥与 Base URL 编辑 `~/.config/attackgraph/.env`，默认镜像编辑 `~/.config/attackgraph/config.yaml`。`attackgraph serve --no-open` 适用于无图形界面的服务器。发布包不带镜像 tar，但沙箱会在首次创建容器时自动拉取默认镜像；可用 `config.yaml` 的 `sandbox.image` 或任务的 `task.sandbox.image` 覆盖，删除默认镜像可关闭沙箱。

凭据放在仓库根目录的 `.env`（已被 gitignore，参考 `.env.example`），CLI 启动时自动加载：

```bash
cp .env.example .env
# 编辑 .env，填入自己的 DEEPSEEK_API_KEY（或 OPENAI_API_KEY）
# 自建网关可用 ATTACKGRAPH_MODEL_BASE_URL 覆盖 https://api.deepseek.com/v1
```

`deepseek/deepseek-flash` 使用 Chat Completions 兼容协议。首次启动会在 `~/.config/attackgraph/config.yaml` 配置默认镜像 `attackgraph/attackgraph-toolset:latest`；配置了 `task.sandbox.image`（或 `config.yaml` 的 `sandbox.image`）时，Agent 获得容器内的动作工具：shell/文件/进程。镜像内安装的 CLI 通过 `tools.json` 声明，启动时渲染进系统提示词，模型用 `run_command` 组合调用。每个任务创建独立的非 internal bridge 网络，容器直接出网。首次创建容器时会探测镜像，本地不存在则自动拉取（默认超时 10 分钟），拉取失败直接报错。未配置镜像时不注册动作工具，宿主进程不会代为发起任何目标连接。

镜像用 `tools.json` 描述自带的 CLI。默认读取镜像内 `/opt/attackgraph/tools.json`；操作者也可以在工作目录放置 `.attackgraph/tools.json`（或用 `serve --tools-file <path>` 指定），该文件对所有任务生效，并在每个任务创建时以只读 bind mount 覆盖镜像内目录：

```json
{
  "version": 1,
  "tools": [
    {
      "name": "nmap",
      "description": "端口与服务扫描；-sV 识别版本，-oX 输出 XML。",
      "usage": "nmap -Pn -sT -sV --top-ports 100 <target> -oX /workspace/nmap.xml"
    }
  ]
}
```

目录只展示 `name`、单行 `description` 与可选单行 `usage`；宿主校验版本、数量上限、工具名格式与重复项后渲染进提示词，不会把条目包装成 typed 工具，也不执行其中的任何命令。目录非法（JSON 错误、字段越界、重名等）会让任务启动失败，不会降级；镜像没有目录时只保留内置 shell/文件/进程工具。需要更多能力时直接在镜像里安装 CLI 并补充目录，或在 skill 中编写调用配方；不要引入容器内 MCP，容器随任务起停，跨调用状态无法保留。

### 工具集镜像

`docker/toolset/` 构建工具集镜像。本地开发默认打标签 `attackgraph-toolset:dev`；发布到 Docker Hub 的默认镜像是 `attackgraph/attackgraph-toolset:latest`，首次启动会写入 `~/.config/attackgraph/config.yaml` 并拉取它：

```yaml
# ~/.config/attackgraph/config.yaml
sandbox:
  image: attackgraph/attackgraph-toolset:latest
```

- 基于固定版本 `ghcr.io/usestrix/strix-sandbox:1.3.0` 的薄层，不重复安装基座已有工具；清空基座 entrypoint，不启动 Caido，也不注入代理环境变量。
- 通过 `/opt/attackgraph/tools.json` 声明 11 个内置 CLI：`nmap`、`ffuf`、`nuclei`、`curl`、`jq`、`nc`、`dig`、`sqlmap`、`python3`、`wget`、`openssl`；目录只用于提示词，实际调用统一走 `run_command`。
- 构建期按 `NUCLEI_TEMPLATES_VERSION` 下载并固化 nuclei 模板，运行期扫描不需要访问 GitHub。
- 内置字典位于 `/opt/attackgraph/wordlists/`；镜像只提供容器工具，不包含 AttackGraph 应用，CLI 与 `serve` 仍在宿主运行。
- 镜像默认用户为 uid 1000 的 `pentester`；若宿主进程不是 uid 1000，bind mount 的 `/workspace` 可能不可写。

```bash
pnpm build:toolset   # 构建本地 attackgraph-toolset:dev
pnpm test:toolset    # --network none 下运行镜像内自检
pnpm publish:toolset # 构建并推送 attackgraph/attackgraph-toolset:latest（需先 docker login）
```

启动查看器（Vite 默认代理到 `http://127.0.0.1:8787`）：

```bash
pnpm --filter @attackgraph/ui dev
```

## HTTP API

AttackGraph 是本地应用，浏览器是它的客户端；后端仅监听 loopback 地址（`127.0.0.1`、`localhost`、`::1`），拒绝 `0.0.0.0` 等对外接口。

| 方法     | 路径                                                  | 说明                                                   |
| -------- | ----------------------------------------------------- | ------------------------------------------------------ |
| `GET`    | `/api/health`                                         | 健康检查                                               |
| `GET`    | `/api/models`                                         | 从已配置的提供商地址读取可选模型                       |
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
- Docker 容器按任务打标签，退出或删除任务时清理；任务、agent 与沙箱数量不设上限，由用户与宿主资源自行控制。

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
pnpm publish:toolset # 构建并推送 attackgraph/attackgraph-toolset:latest（需先 docker login）
pnpm test:toolset  # 在 --network none 容器内运行工具集自检
pnpm package       # 构建可全局安装的 tgz 发布包
pnpm test:package  # 临时全局安装发布包并冒烟同源 UI/API
```

## 运行期目录

三类存储目标互相独立：

- **任务快照**：当前工作目录下的 `runs/<task-id>/`，是任务数据的唯一真相，删除任务时整目录删除；
- **全局漏洞索引**：`$XDG_DATA_HOME/attackgraph/attackgraph.db`（默认 `~/.local/share/attackgraph/attackgraph.db`，可用 `ATTACKGRAPH_DB_PATH` 或 `--db` 覆盖），只保存可重建的派生数据，用于跨任务/跨工作目录的漏洞检索与统计；
- **全局配置**：`~/.config/attackgraph/` 下的 `.env` 保存模型密钥与网关地址，`config.yaml` 保存默认工具集镜像，`skills/` 是发布包首次启动时生成的技能包副本。配置目录可用 `ATTACKGRAPH_CONFIG_DIR` 覆盖。

```text
runs/<task-id>/
  run.json                 # 任务记录与状态
  task-spec.json           # 创建时的任务配置（模型/说明/沙箱）
  events.jsonl             # 追加式事件日志（所有画布）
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

M1–M9 已完成：核心图、布局、本地后端、单/多 Agent、报告、UI、集成与安全加固均已落地。`TaskService` 通过 `TaskExecutor` 直接驱动 Agent 运行时（暂停/恢复/取消、用量统计、沙箱命令与报告落盘），并通过全局 SQLite 索引提供跨工作目录的漏洞检索；`pnpm test`、`pnpm test:e2e` 与可选的 Docker 集成测试共同作为发布门禁。
