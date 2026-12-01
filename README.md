# AttackGraph

图原生的垂直渗透 Agent —— 桌面客户端。

## 核心功能

把每一步判断、证据与结论写入追加式事件日志，实时投影为可查看、可导出的攻击图；任务在独立 Docker 沙箱中由 root Agent 协调子 Agent 执行，并生成任务总结与漏洞报告。

界面为 IDE 式三栏布局：

- **左栏**：任务列表与漏洞索引，各自可折叠
- **中栏**：推理画布（攻击图）与资产视图，通过活动栏标签切换
- **右栏**：常驻对话区，可在活动栏最右侧一键收起

前后端通过 Electron IPC 通信，**不监听任何 TCP 端口**，也不再有 HTTP / SSE 传输层。

## 环境要求

- Windows 10+、Linux x64 或 macOS
- Node.js >= 22.13.0（仅构建时需要）
- Docker（执行沙箱任务时需要；Windows 会自动连接 `//./pipe/docker_engine`）
- 可访问模型 API；首次启动会拉取默认工具集镜像

## 安装包

### 已构建产物路径

本仓库已构建出 Windows x64 免安装版本，直接运行即可：

```
packages/desktop/release/win-unpacked/AttackGraph.exe
```

- 产物大小：约 355 MB
- 免安装，拷贝整个 `win-unpacked` 目录后双击 `AttackGraph.exe` 运行
- 启动后直接进入界面，数据自动写入系统标准目录，无需选择工作目录

### 重新构建

```bash
corepack pnpm install
corepack pnpm build:desktop          # 编译 TS + 构建 UI + 打包主进程
corepack pnpm package                # 追加执行 electron-builder
```

`pnpm package` 会把产物输出到 `packages/desktop/release/`。

> **关于打包目标**：当前 Windows 目标设为 `dir`，产出上述免安装目录，因为生成 NSIS 安装程序需要联网下载 `nsis-3.0.4.1.7z` 等二进制资源。需要 `.exe` 安装程序时，在有网络的环境把 `win.target` 改回 `[nsis]` 并补回 `nsis` 配置段即可。
>
> 配置中的 `electronDist` 指向 `node_modules` 内已解压的 Electron 发行目录，用于跳过打包时的 Electron 下载。

## 首次配置

首次启动会在配置目录创建 `config.yaml` 并提示配置模型与沙箱镜像：

- Windows：`%APPDATA%\attackgraph\config.yaml`
- Linux / macOS：`~/.config/attackgraph/config.yaml`

文件权限为 `600`：

```yaml
model:
  provider: deepseek # deepseek | openai | openai-compatible
  api_key: sk-...
  base_url: https://api.deepseek.com/v1 # 可省略；openai-compatible 必填
sandbox:
  image: gammer0/attackgraph-toolset:latest
```

- `model.provider` 必须与任务的模型前缀一致。
- 省略 `base_url` 时使用 provider 的默认地址；`openai-compatible` 必须显式填写。
- 删除 `sandbox.image` 表示不使用沙箱，此时任务没有命令执行能力。

模型连接只从该文件读取，不读取环境变量或 `.env`。配置也可通过菜单 **配置 → 配置（Ctrl+,）** 在应用内编辑。

技能包（`skills/<name>/SKILL.md`）与工具目录（`tools.json`）不会自动生成，需要时在配置目录下自行创建；没有技能包时仍可创建不绑定技能的通用子 Agent。

## 创建任务

菜单 **文件 → 新建任务（Ctrl+N）** 打开创建弹窗，填写：

| 字段     | 说明                                                             |
| -------- | ---------------------------------------------------------------- |
| 任务名称 | 显示在标签栏与状态栏                                             |
| 目标     | 每行一个或逗号分隔，仅用于提示词与报告语义，不作为运行期访问限制 |
| 模型     | 从模型目录选择，或手动输入 `<provider>/<model>`                  |
| 描述     | 凭据、范围或提示等上下文，可省略                                 |

任务创建后立即开始执行，可在左栏右键菜单中暂停、恢复、取消或删除。

## 工具集镜像与工具目录

默认镜像 `gammer0/attackgraph-toolset:latest` 会在首次使用沙箱时自动拉取，本地已存在则直接使用。镜像内置 nmap、ffuf、nuclei、sqlmap、curl 等工具，并固化 nuclei 模板与常用字典，运行期扫描不需要访问 GitHub。

- 使用其他镜像：修改 `config.yaml` 的 `sandbox.image`，或为单个任务设置 `task.sandbox.image`。
- 镜像默认用户为 uid 1000 的 `pentester`；若宿主进程 uid 不同，挂载到容器的 `/workspace` 可能不可写。
- 自定义工具集可基于 `docker/toolset/Dockerfile` 构建，构建方式见该目录与 `scripts/build-toolset.sh`。

工具目录只用于提示词展示，实际调用仍由 Agent 通过 `run_command` 组合执行。目录从配置目录下的 `tools.json` 读取，格式：

```json
{
  "version": 1,
  "tools": [{ "name": "nmap", "description": "端口与服务扫描；-sV 识别版本，-oX 输出 XML。" }]
}
```

目录格式非法会导致任务启动失败；删除该文件表示不再向提示词注入工具目录。

## 攻击图节点类型

节点类型定义在 [`packages/shared/src/ontology.ts`](packages/shared/src/ontology.ts)，Agent 可写 7 类，`note` 仅由操作者创建：

| type            | 含义                                                  | 创建方式                                  |
| --------------- | ----------------------------------------------------- | ----------------------------------------- |
| `intent`        | 意图：根据已有事实和其他 agent 信息，下一步想尝试什么 | `graph_add`                               |
| `suspicion`     | 疑点：怀疑可能存在漏洞的接口、功能或配置              | `graph_add`                               |
| `action`        | 行动：由 intent/suspicion 驱动的执行指令或尝试        | `graph_add`                               |
| `verification`  | 验证：动作执行后对疑点/意图的验证结果                 | `graph_add` / `graph_update`              |
| `fact`          | 事实：已经获得或已经证实的信息                        | `graph_add`，通常由 verification 成功产生 |
| `milestone`     | 里程碑：阶段性成果或任务总结                          | 人工规则 / `graph_summary`                |
| `communication` | 通信：跨 chain / agent 的引用与回执                   | `graph_link` / `communicate`              |
| `note`          | 注释：操作者批注，绑定到已有节点                      | 仅操作者，Agent 不得创建                  |

节点类型创建后不可修改。状态表示语义进度：

- `ready`：已创建但尚未开始推理；
- `running`：LLM 当前正在推理这个节点的语义，同一 chain 最多一个；
- `suspended`：被通信/用户代理/任务暂停打断，保留上下文，可恢复；
- `success` / `fail` / `partial`：语义已有结论；
- `abandoned`：主动放弃，不再恢复。

蓝光跟随所有 `running` 节点，而不是最新节点；`suspended` 节点使用独立的挂起标记。

## 数据位置

数据统一存放在操作系统的标准数据目录，没有「工作区」概念，也不需要手动选择文件夹：

| 平台    | 数据目录                                              |
| ------- | ----------------------------------------------------- |
| Windows | `%LOCALAPPDATA%\attackgraph`                          |
| macOS   | `~/Library/Application Support/attackgraph`           |
| Linux   | `$XDG_DATA_HOME/attackgraph`（默认 `~/.local/share`） |

目录结构：

```
attackgraph/
  tasks/<task-id>/     # 任务快照：事件日志、攻击图、总结、漏洞报告与导出文件
  ui-state/            # 窗口尺寸等界面状态
  attackgraph.db       # 全局漏洞索引
```

删除任务时对应 `tasks/<task-id>/` 整目录删除。

配置文件按平台惯例单独存放（配置 ≠ 数据）：

| 平台    | 配置目录                 |
| ------- | ------------------------ |
| Windows | `%APPDATA%\attackgraph\` |
| macOS   | `~/.config/attackgraph/` |
| Linux   | `~/.config/attackgraph/` |

配置目录包含 `config.yaml`、`skills/` 与 `tools.json`。

两个目录都可用环境变量覆盖：`ATTACKGRAPH_DATA_DIR`（数据）与 `ATTACKGRAPH_CONFIG_DIR`（配置）。

Docker 镜像 `gammer0/attackgraph-toolset:latest` 不会被应用删除；需要清理时手动执行 `docker rmi`。

## 项目结构

```
packages/
  shared/    # 共享类型、本体定义、Zod schema
  core/      # 事件日志、攻击图投影、资产派生
  layout/    # 基于 elkjs 的图布局
  reports/   # 任务总结与漏洞报告渲染
  sandbox/   # Docker 沙箱驱动
  agent/     # Agent 循环、工具调用、多 Agent 协调
  server/    # 任务服务、IPC 桥接、事件总线（EventHub）
  ipc/       # 主进程 / 渲染进程共享的 IPC 契约
  ui/        # React 渲染层（Vite 构建）
  desktop/   # Electron 主进程、preload、打包配置
docker/toolset/   # 工具集镜像定义
fixtures/         # 本地演示靶场
docs/             # 架构与提示词优化说明
scripts/          # 工具集构建 / 发布 / 冒烟脚本
```

## 开发

```bash
corepack pnpm install
corepack pnpm typecheck        # tsc -b
corepack pnpm test             # vitest run
corepack pnpm lint             # biome check .
corepack pnpm lint:fix         # biome check --write .
corepack pnpm build:desktop    # 编译 + 构建 UI + 打包主进程
```

`pnpm` 未加入 PATH 时，统一用 `corepack pnpm ...` 调用。

修改前端后需要同时重建两侧才能生效：`packages/ui` 的 `vite build` 产物会被复制到主进程的 `dist/web` 下，由自定义 `app://bundle/` 协议加载。

## 本地演示靶场

仓库内置一个依赖为零的 Web CTF 靶场，覆盖 robots 枚举、SQL 注入登录绕过、后台命令注入和路径穿越：

```bash
corepack pnpm lab:web-ctf        # http://127.0.0.1:8080
```

详细入口和前置条件见 [`fixtures/web-ctf-lab/README.md`](fixtures/web-ctf-lab/README.md)。

## 文档

- [`docs/architecture.md`](docs/architecture.md)：整体架构与数据流
- [`docs/prompt-optimization.md`](docs/prompt-optimization.md)：提示词设计与优化
- [`IMPLEMENTATION.md`](IMPLEMENTATION.md)：实现细节
- [`DESIGN.md`](DESIGN.md)：设计说明
