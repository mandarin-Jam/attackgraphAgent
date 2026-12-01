# AttackGraph

图原生的垂直渗透 Agent。

## 核心功能

把每一步判断、证据与结论写入追加式事件日志，实时投影为可查看、可导出的攻击图；任务在独立 Docker 沙箱中由 root Agent 协调子 Agent 执行，并生成任务总结与漏洞报告。

## 环境要求

- Linux x64、macOS，或 Windows（Windows 使用 Docker Desktop 的 Linux 容器）
- Node.js >= 22.13.0
- Docker（执行沙箱任务时需要；Windows 会自动连接 `//./pipe/docker_engine`）
- 可访问模型 API；首次启动会拉取默认工具集镜像

## 安装与启动

### 发布包

从 [GitHub Releases](https://github.com/mandarin-Jam/attackgraphAgent/releases) 下载 `attackgraph-<version>.tgz`，然后全局安装并启动：

```bash
npm install -g ./attackgraph-<version>.tgz
attackgraph
```

`attackgraph` 默认监听 `127.0.0.1:8787`，启动后自动打开浏览器工作台；如需换端口使用 `attackgraph --port <端口>`。

## 首次配置

首次启动会创建 `~/.config/attackgraph/` 与 `skills/`，并提示配置模型与沙箱镜像。所有配置写入 `~/.config/attackgraph/config.yaml`（权限 `600`）：

```yaml
model:
  provider: deepseek # deepseek | openai | openai-compatible
  api_key: sk-...
  base_url: https://api.deepseek.com/v1 # 可省略；openai-compatible 必填
sandbox:
  image: gammer0/attackgraph-toolset:latest
```

- `model.provider` 必须与任务的 `task.model` 前缀一致。
- 省略 `base_url` 时使用 provider 的默认地址；`openai-compatible` 必须显式填写。
- 删除 `sandbox.image` 表示不使用沙箱，此时任务没有命令执行能力。

模型连接只从该文件读取，不读取环境变量或 `.env`。技能包（`skills/<name>/SKILL.md`）与工具目录（`tools.json`）不会自动生成，需要时在 `~/.config/attackgraph/` 下自行创建；没有技能包时仍可创建不绑定技能的通用子 Agent。

如需更换或清除已保存的 API Key，运行：

```bash
attackgraph config reset-api-key
```

该命令只清除 `model.api_key`，保留 `model.provider`、`model.base_url` 与 `sandbox.image`；下次启动 `attackgraph` 时会提示重新输入 API Key。

## 创建任务

编写任务配置：

```yaml
version: 1
task:
  name: example-assessment
  targets:
    - https://example.com
  model: deepseek/deepseek-flash
  description: 凭据、范围或提示等上下文，会提供给 Agent # 可省略
  sandbox:
    image: gammer0/attackgraph-toolset:latest # 可省略，沿用全局配置
```

提交任务：

```bash
attackgraph task create --config ./attackgraph-task.yaml
```

任务创建后立即开始执行，可在工作台中暂停、恢复、取消或删除。`task.model` 支持 `deepseek/<model>`、`openai/<model>` 与 `openai-compatible/<model>`。`targets` 只用于提示词与报告语义，不作为运行期访问限制。

## 本地演示靶场

仓库内置一个依赖为零的 Web CTF 靶场，覆盖 robots 枚举、SQL 注入登录绕过、后台命令注入和路径穿越：

先启动 AttackGraph 服务：

```bash
attackgraph
```

再在另一个终端运行：

```bash
attackgraph test
```

命令不接受参数，会复用已启动的服务，只启停内置靶场，并在前台展示演示任务状态；任务结束后停止靶场服务。也可单独启动靶场手工验证：

```bash
npm run lab:web-ctf        # http://127.0.0.1:8080
```

详细入口和前置条件见 [`fixtures/web-ctf-lab/README.md`](fixtures/web-ctf-lab/README.md)。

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

## 工具集镜像与工具目录

默认镜像 `gammer0/attackgraph-toolset:latest` 会在首次使用沙箱时自动拉取，本地已存在则直接使用。镜像内置 nmap、ffuf、nuclei、sqlmap、curl 等工具，并固化 nuclei 模板与常用字典，运行期扫描不需要访问 GitHub。

- 使用其他镜像：修改 `config.yaml` 的 `sandbox.image`，或为单个任务设置 `task.sandbox.image`。
- 镜像默认用户为 uid 1000 的 `pentester`；若宿主进程 uid 不同，挂载到容器的 `/workspace` 可能不可写。
- 自定义工具集可基于 `docker/toolset/Dockerfile` 构建，构建方式见该目录与 `scripts/build-toolset.sh`。

工具目录只用于提示词展示，实际调用仍由 Agent 通过 `run_command` 组合执行。目录只从 `~/.config/attackgraph/tools.json` 读取；推荐从工具集镜像导出：

```bash
attackgraph tools sync
```

该命令从 `config.yaml` 的 `sandbox.image`（未配置时使用默认镜像）中读取 `/opt/attackgraph/tools.json` 并写入全局配置；已存在时需加 `--force` 覆盖。也可以手动创建或替换该文件：

```json
{
  "version": 1,
  "tools": [{ "name": "nmap", "description": "端口与服务扫描；-sV 识别版本，-oX 输出 XML。" }]
}
```

目录格式非法会导致任务启动失败；删除该文件表示不再向提示词注入工具目录。

## 数据位置

- 任务快照：`./runs/<task-id>/`，包含事件日志、攻击图、任务总结、漏洞报告与导出文件；删除任务时整目录删除。
- 全局漏洞索引：默认 `~/.local/share/attackgraph/attackgraph.db`；Windows 默认 `%LOCALAPPDATA%\attackgraph\attackgraph.db`。
- 全局配置、技能包与工具目录：默认 `~/.config/attackgraph/`；Windows 默认 `%APPDATA%\attackgraph\`。工具目录可用 `attackgraph tools sync` 从镜像导出。
- 用 `attackgraph index scan` 可将已有任务快照导入全局漏洞索引。

## 卸载与清理

npm 7+ 不会在卸载时执行包的 uninstall 生命周期脚本，因此需要先显式清理数据，再卸载包：

```bash
attackgraph uninstall        # 只列出将删除的路径
attackgraph uninstall --yes  # 删除配置、数据库与任务快照
npm uninstall -g attackgraph
```

`attackgraph uninstall --yes` 会删除：

- 全局配置目录（`config.yaml`、`skills/`、`tools.json`）
- 全局数据目录（漏洞数据库及安装状态）
- 已记录的 runs 根目录，以及当前目录下包含任务快照的 `runs/`

**Docker 镜像 `gammer0/attackgraph-toolset:latest` 不会被删除。**

如果曾通过环境变量或命令行参数使用过未记录的自定义路径，需要手动删除对应目录。
