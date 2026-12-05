# AttackGraph 使用指南

面向最终用户。安装程序：`AttackGraph Setup 0.1.0.exe`。

## 环境要求

- Windows 10 及以上（x64）
- Docker Desktop（运行任务必需；需启用 Linux 容器，应用会自动连接 `//./pipe/docker_engine`）
- 可访问模型 API 的网络
- 首次运行任务时会自动拉取工具集镜像 `gammer0/attackgraph-toolset:latest`（约数 GB，请留足时间与磁盘）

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
- `tools.json`：工具目录，仅用于提示词展示；删除则不注入

## 界面说明

IDE 式三栏布局：

- **左栏**：任务列表与漏洞索引，两块各自可折叠。右键任务可暂停、恢复、取消、删除
- **中栏**：活动栏标签切换「推理」与「资产」视图；推理视图展示攻击图，可切换多个画布标签（Alt+1…9 快速切换）
- **右栏**：常驻对话区，与 Agent 直接对话。活动栏最右侧的 `«` 按钮可收起整列
- **底部输出栏**：系统信息与错误日志，可切换「全部 / 仅错误」并清空；`Ctrl+J` 折叠或展开
- **底部状态栏**：当前任务名与状态、标签数

画布上右键节点可「引用到对话」，把该节点作为上下文发给 Agent。

## 创建任务

菜单 **文件 → 新建任务（Ctrl+N）**：

| 字段     | 说明                                                             |
| -------- | ---------------------------------------------------------------- |
| 任务名称 | 显示在标签栏与状态栏                                             |
| 目标     | 每行一个或逗号分隔，仅用于提示词与报告语义，不作为运行期访问限制 |
| 模型     | 从模型目录选择，或手动输入 `<provider>/<model>`                  |
| 描述     | 凭据、范围或提示等上下文，可省略                                 |

任务创建后立即开始执行。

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
Remove-Item "$env:APPDATA\attackgraph" -Recurse -Force        # 配置、技能包、工具目录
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
