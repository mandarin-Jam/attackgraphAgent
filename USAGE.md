# AttackGraph 使用指南

面向最终用户。安装程序：`AttackGraph Setup 0.1.0.exe`。

## 环境要求

- Windows 10 及以上（x64）
- Docker Desktop（运行任务必需；需启用 Linux 容器，应用会自动连接 `//./pipe/docker_engine`）
- 可访问模型 API 的网络
- 沙箱终端依赖随应用打包的 `ttyd`；自行从源码打包前执行 `npm run fetch:ttyd` 下载对应平台二进制
- 首次运行任务时会自动拉取工具集镜像 `gammer0/attackgraph-toolset:latest`（约数 GB，请留足时间与磁盘）。该镜像基于 Kali Rolling，内置 nmap、ffuf、nuclei、sqlmap 等工具。

> 不使用 Docker 时应用仍可启动并浏览界面，但任务没有命令执行能力。

## 安装

1. 双击 `AttackGraph Setup 0.1.0.exe`
2. 选择安装目录（默认 `%LOCALAPPDATA%\Programs\attackgraph`）
3. 安装完成后从开始菜单或桌面快捷方式启动

安装包未做代码签名，Windows SmartScreen 首次运行会提示「未知发布者」，选择「更多信息 → 仍要运行」即可。

卸载：设置 → 应用 → AttackGraph → 卸载，或运行安装目录下的 `Uninstall AttackGraph.exe`。

## 首次配置

首次启动时应用需要模型配置。通过菜单 **配置 → 配置（Ctrl+,）** 打开配置页，或直接编辑配置文件：

- Windows：`%APPDATA%\attackgraph\config.yaml`
- 首次启动前该文件可能不存在，可在配置页保存后生成

```yaml
model:
  provider: deepseek # deepseek | openai | openai-compatible
  api_key: sk-...
  base_url: https://api.deepseek.com/v1 # 可省略；openai-compatible 必填
sandbox:
  image: gammer0/attackgraph-toolset:latest
```

| 字段             | 说明                                                         |
| ---------------- | ------------------------------------------------------------ |
| `model.provider` | 必须与任务使用的模型前缀一致                                 |
| `model.api_key`  | 模型服务的 API Key                                           |
| `model.base_url` | 省略时用 provider 默认地址；`openai-compatible` 必须显式填写 |
| `sandbox.image`  | 沙箱镜像；删除该项表示不使用沙箱，此时任务无命令执行能力     |

模型连接只从该文件读取，不读取环境变量或 `.env`。

配置目录（`%APPDATA%\attackgraph\`）同时还存放：

- `skills/<name>/SKILL.md`：技能包，不会自动生成，需要时自行创建

工具目录由沙箱镜像提供（`/opt/attackgraph/tools.json`），宿主侧程序启动容器后读取并注入提示词；配置目录不再保存 `tools.json`。

### MCP 服务器

配置页「MCP 服务器」区（或 `config.yaml` 的 `mcp.servers`）可接入任意 [MCP](https://modelcontextprotocol.io/) 服务器，任务运行时其工具会以 `<名称>_<工具名>` 提供给 Agent：

```yaml
mcp:
  servers:
    - name: files                                  # 工具前缀，需唯一
      command: npx                                 # stdio：本地进程
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"]
      env: { ROOT: /workspace }                    # 可选：进程环境变量
      tools: ["read_file", "list_directory"]       # 可选：工具白名单
    - name: web
      url: https://mcp.example.com/mcp             # http（默认 Streamable HTTP）
      # transport: sse                           # 或 sse
```

- 每个服务器用 `command`（stdio）**或** `url`（http/sse）二选一；`enabled: false` 可临时停用。
- stdio 进程在**应用（宿主）进程内**启动，因此命令需是宿主可执行的（例如 Windows 上的 `npx`、`node`）；它能访问宿主文件系统。
- 每次任务运行开始时连接、结束时关闭；单个服务器连接失败会被记录并跳过，不影响任务启动。
- 工具名带服务器前缀（如 `files_read_file`），避免多个服务器冲突；其调用结果同样按攻击图记录规则写入。

## 界面说明

IDE 式三栏布局：

- **左栏**：任务列表与漏洞索引，两块各自可折叠。右键任务可暂停、恢复、取消、归档、删除。任务状态含义：
  - `运行中` / `已暂停` / `待开始`：常规执行状态；
  - `已总结`（completed）：Agent 已输出总结，**等待后续指令**。此状态可「恢复」继续任务，容器与会话保持可用；也可「归档」或「取消并删除」；
  - `已归档`（archived）：**停止 Agent 会话并释放沙箱容器**，任务变为只读、不可恢复；保留运行目录以便回看成果；
  - **取消即终态**：右键「取消」会停止会话、释放容器并**删除任务及其运行目录**，等同于删除（不保留 `cancelled` 记录）。
- **中栏**：活动栏标签切换「推理」与「资产」视图；推理视图展示攻击图，可切换多个画布标签（Alt+1…9 快速切换）
- **右栏**：常驻对话区，与 Agent 直接对话。活动栏最右侧的 `«` 按钮可收起整列；对话只显示操作者消息与 Agent 回复，Agent 之间的通信只写入 mailbox 与攻击图，不进入对话
- **底部输出栏**：所有层的运行日志（主进程、内嵌服务、界面），可切换「全部 / 警告+ / 仅错误」并清空；`Ctrl+J` 折叠或展开。日志同时写入数据目录下的 `logs/app.log`（5 MB 轮转，保留一份 `app.log.1`），重启后仍可回看
- **沙箱终端**：输出栏的「沙箱」页会为当前任务启动宿主侧 `ttyd`，通过 `docker exec -it` 进入容器；需要 `docker` 命令在 PATH 中。终端由 ttyd 自带前端提供，关闭页面即结束进程
- **底部状态栏**：当前任务名与状态、标签数

画布上右键节点可「引用到对话」，把该节点作为上下文发给 Agent。发送时会按引用节点所属 chain 直接投递给对应 Agent；一条消息引用多个 chain 时会并发投递并在对话区合并显示。

画布交互：

- 节点卡片固定 288×152，只显示类型/状态与标题（标题即一级摘要，最多 4 行）；`lines` 作为详情，不画在卡片上
- 左键点击节点在右下角打开详情面板（全文 lines、refs 跳转、复制全文、引用到对话），`Esc` 或右上角 ✕ 关闭
- 右上角是整图缩略图，可拖动/缩放导航；右下角留给节点详情面板
- 布局变化（新增节点、重新排版）时视口自动 fit；只是文本或状态变化时保持当前视口

## 创建任务

菜单 **文件 → 新建任务（Ctrl+N）**：

| 字段     | 说明                                                             |
| -------- | ---------------------------------------------------------------- |
| 任务名称 | 显示在标签栏与状态栏                                             |
| 目标     | 每行一个或逗号分隔，仅用于提示词与报告语义，不作为运行期访问限制 |
| 模型     | 从模型目录选择，或手动输入 `<provider>/<model>`                  |
| 描述     | 凭据、范围或提示等上下文，可省略                                 |
| 附件     | 从本地选择文件，复制到任务的 `workspace/attachments/`，可省略     |

任务创建后立即开始执行。任务是唯一入口：没有任务配置文件，也不接受 YAML 或默认值导入，所有字段都由该弹窗填写。

附件在任务创建后复制进宿主的 `runs/<task-id>/workspace/attachments/`，同一路径挂载到容器内 `/workspace`，因此容器重建后仍在。启动/恢复提示词会列出已上传附件的容器内路径（如 `/workspace/attachments/payload.txt`），Agent 可直接读取、解压或分析。单个附件上限 25 MB，单任务合计上限 100 MB；同名文件自动加 ` (1)`、` (2)` 后缀，不会互相覆盖。任务归档后不再接受新附件；「已总结」状态仍可继续添加并恢复执行（取消会直接删除任务）。

## 攻击图节点类型

| type            | 含义                                               |
| --------------- | -------------------------------------------------- |
| `intent`        | 意图：下一步想尝试什么                             |
| `suspicion`     | 疑点：怀疑可能存在漏洞的接口、功能或配置           |
| `action`        | 行动：由 intent/suspicion 驱动的执行指令或尝试     |
| `verification`  | 验证：动作执行后对疑点/意图的验证结果              |
| `fact`          | 事实：已经获得或已经证实的信息                     |
| `milestone`     | 里程碑：阶段性成果或任务总结                       |
| `communication` | 通信：跨 chain / agent 的引用与回执                |
| `note`          | 注释：操作者批注，绑定到已有节点（Agent 不可创建） |

节点 id 自动命名为「类型首字母 + 该类型已创建数量」：`I1`、`S1`、`A1`、`V1`、`F1`、`M1`、`C1`。
通信节点标题按消息类型区分：request 为「通信请求：来源」，reply 为「通信回执：来源」，inform 为「通信通知：来源」。

节点内容分两层：`title`（画布卡片上唯一可见的文本，写成一句话结论）与 `lines`（细节，只在详情面板展示）。

状态语义：

- `ready`：已创建但尚未开始推理
- `running`：LLM 正在推理该节点，同一 chain 最多一个
- `suspended`：被通信/暂停打断，保留上下文，可恢复
- `success` / `fail` / `partial`：语义已有结论
- `abandoned`：主动放弃，不再恢复

## 数据位置

| 平台    | 数据目录                                              |
| ------- | ----------------------------------------------------- |
| Windows | `%LOCALAPPDATA%\attackgraph`                          |
| macOS   | `~/Library/Application Support/attackgraph`           |
| Linux   | `$XDG_DATA_HOME/attackgraph`（默认 `~/.local/share`） |

```
attackgraph/
  tasks/<task-id>/     # 任务快照：事件日志、攻击图、总结、漏洞报告与导出文件
  ui-state/            # 窗口尺寸等界面状态
  attackgraph.db       # 全局漏洞索引
  logs/app.log         # 应用日志（警告、错误与运行信息）
```

配置与数据分开存放：

| 平台    | 配置目录                 |
| ------- | ------------------------ |
| Windows | `%APPDATA%\attackgraph\` |
| macOS   | `~/.config/attackgraph/` |
| Linux   | `~/.config/attackgraph/` |

两者均可用环境变量覆盖：`ATTACKGRAPH_DATA_DIR`、`ATTACKGRAPH_CONFIG_DIR`。

## 完全清理

退出应用后删除以下内容：

```powershell
# Windows
Remove-Item "$env:LOCALAPPDATA\attackgraph" -Recurse -Force   # 任务数据与数据库
Remove-Item "$env:APPDATA\attackgraph" -Recurse -Force        # 配置与技能包
Remove-Item "$env:LOCALAPPDATA\Programs\attackgraph" -Recurse -Force  # 程序本体
```

Docker 镜像不会被应用删除，需要时手动清理：

```bash
docker rmi gammer0/attackgraph-toolset:latest
```

## 常见问题

**任务创建后一直停在「运行中」** — 检查 Docker 是否运行、沙箱镜像是否已拉取完成。

**画布没有内容** — 任务尚未产生攻击图，等待 Agent 输出节点；或该任务确实没有可用目标。

**模型调用失败** — 检查 `config.yaml` 中 `provider` 与任务模型前缀是否一致、API Key 是否有效。

**挂载目录不可写** — 工具集镜像默认用户为 uid 1000 的 `pentester`；宿主 uid 不同时容器内 `/workspace` 可能不可写。
