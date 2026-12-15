# AttackGraph

图原生的垂直渗透测试 Agent —— Windows 桌面客户端。

把每一步判断、证据与结论写入追加式事件日志，实时投影为可查看、可导出的攻击图；任务在独立 Docker 沙箱中由 composer Agent 协调并派生 task Agent 执行，支持多 Agent 群聊协作、实时会话、漏洞报告与任务总结。界面为 IDE 式布局：左侧任务与漏洞栏、中间推理画布、右侧常驻群聊对话区，底部为日志与沙箱终端。前后端通过 Electron IPC 通信，应用本身不监听任何对外 TCP 端口。

## 主要功能

- **攻击图推理**：节点（意图 / 疑点 / 行动 / 验证 / 事实 / 里程碑 / 通信）与有向边组成 DAG；节点内容不可变，只有状态可变。画布支持类型筛选、缩略图导航、全屏（`Alt+F`）与节点聚焦。
- **多 Agent 协作**：每个任务以 composer Agent 为主，可按需通过 `create_agent` 派生独立 chain 的 task Agent，并为其装配可选技能包（`skills/<name>/SKILL.md`）。composer 与 task Agent 通过 `communicate` 工具互相通信，通信记录写入同一份会话日志并投影为 `communication` 节点。
- **群聊式对话**：右侧常驻对话框按任务展示所有参与者（操作者、composer、各 task Agent）的消息与过程记录。不 `@` 时消息对全部 agent 可见，`@agent` 为定向发送；同一轮推理与工具调用折叠在对应回复下，回复中的 `chain/node` 引用可点击跳转到画布节点。点击画布节点也可定位到产生该节点的对话。
- **独立沙箱**：每个任务一个 Docker 容器（基于工具集镜像）与独立 bridge 网络；`/workspace` 挂载任务工作区，`exec_command` 在持久 PTY 中执行命令，`read_output` / `write_stdin` / `stop_process` 管理长任务。工具集镜像提供 nmap、ffuf、nuclei、sqlmap 等工具，工具目录注入提示词。
- **漏洞报告与导出**：Agent 通过报告工具生成漏洞报告（含 CVSS 3.1 评分、CWE/CVE、PoC 与修复建议），保存为任务内的 Markdown、JSON、CSV、SARIF（`report.sarif`）与任务总结（`task_summary.md`）；全局漏洞索引支持按严重度筛选与全文搜索。
- **生命周期与持久化**：任务可暂停、恢复、归档、取消、删除；运行中任务重启后以暂停状态恢复。事件、图、会话、报告与布局缓存均保存在本地数据目录，应用重启后可回看。
- **扩展能力**：配置页可接入 MCP 服务器（stdio / HTTP / SSE），其工具以 `<名称>_<工具名>` 形式交给 Agent；支持附件（创建任务时上传，挂载到 `/workspace/attachments/`）与自定义提示词技能的动态加载。
- **桌面集成**：底部输出栏展示日志（写入 `logs/app.log`，5 MB 轮转）并可打开宿主侧沙箱终端（内嵌 ttyd，经 `docker exec` 进入容器）；状态栏可切换浅色/深色主题；任务、漏洞、配置均通过键盘快捷键与菜单访问。

## 快速开始

**使用**：运行 `AttackGraph Setup 1.0.0.exe` 安装（或从源码执行 `corepack pnpm install` 后运行 `corepack pnpm --filter @attackgraph/desktop dev`），首次启动后在配置页填写模型 API Key。详见下文「主要功能」与「快速开始」。

## Docker 容器构建

沙箱工具集镜像基于 Kali Rolling，由 [`docker/toolset/Dockerfile`](docker/toolset/Dockerfile) 构建，内置 nmap、ffuf、nuclei、sqlmap、curl、jq 等工具，并把 `tools.json` 与字典文件放到 `/opt/attackgraph/`、将 `/workspace` 作为工作目录。

```bash
# 构建默认镜像 attackgraph-toolset:dev（需 Docker daemon 可用）
pnpm build:toolset

# 指定镜像名构建
pnpm build:toolset -- my-namespace/attackgraph-toolset:latest

# 构建并冒烟校验（离线 CLI 检查 + 启动检查 + 镜像元数据）
pnpm test:toolset

# 构建并推送到 Docker Hub（镜像名需包含命名空间）
pnpm publish:toolset -- my-namespace/attackgraph-toolset:latest
```

可通过环境变量覆盖构建参数：

| 变量                             | 默认值                          | 说明                           |
| -------------------------------- | ------------------------------- | ------------------------------ |
| `ATTACKGRAPH_TOOLSET_IMAGE`      | `attackgraph-toolset:dev`       | 构建产出的镜像名               |
| `ATTACKGRAPH_TOOLSET_BASE_IMAGE` | `kalilinux/kali-rolling:latest` | 基础镜像，本地不存在时自动拉取 |
| `NUCLEI_TEMPLATES_VERSION`       | `v10.5.2`                       | 固定的 Nuclei 模板版本         |

构建脚本会自动透传宿主 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`（跳过 `127.0.0.1`、`localhost` 等容器内不可达的代理）。Dockerfile 可覆盖的构建参数还包括 `BASE_IMAGE`、`GH_PROXY`、`PIP_INDEX`。应用运行任务时从配置的 `sandbox.image` 拉取该镜像并挂载任务工作区到 `/workspace`。

## 环境要求

- Windows 10 及以上（x64）
- Docker Desktop（运行任务必需，需启用 Linux 容器）
- 可访问模型 API 的网络
- 开发与构建需 Node.js ≥ 22.13 与 pnpm 9.15.4

## 数据与配置

- 数据目录（默认 `%LOCALAPPDATA%\attackgraph`，可用 `ATTACKGRAPH_DATA_DIR` 覆盖）：`tasks/`、`attackgraph.db`（全局漏洞索引）、`ui-state/`、`logs/`。
- 配置目录（默认 `%APPDATA%\attackgraph\`，可用 `ATTACKGRAPH_CONFIG_DIR` 覆盖）：`config.yaml` 与 `skills/`。
- 模型、沙箱默认镜像与 MCP 服务器均可在应用内配置页修改，保存后对新启动或恢复的任务生效。

## 文档

当前仅保留本 README，其它设计稿与说明文稿已移除。
