# AttackGraph

图原生的垂直渗透 Agent。Agent 的每一步判断、证据与结论都会写入追加式事件日志，并实时投影为可查看、可导出的攻击图。

## 功能

- **攻击图谱**：节点、边与证据自动沉淀为图，支持画布查看、实时更新与 SVG 导出。
- **单 / 多 Agent**：任务可选择单 Agent 或 root + 子 Agent 协作模式。
- **沙箱执行**：每个任务使用独立的 Docker 容器与网络，命令、文件与进程操作都在容器内完成。
- **工具集镜像**：内置 nmap、ffuf、nuclei、sqlmap、curl 等渗透工具及 nuclei 模板、字典。
- **任务总结与报告**：生成任务总结、漏洞列表、Markdown 报告、CSV/JSON/SARIF 与覆盖率数据。
- **本地工作台**：浏览器中查看任务、攻击图、报告与产出物，支持暂停、恢复、取消与删除任务。
- **漏洞索引**：跨任务、跨工作目录检索与统计漏洞。
- **操作者注释**：在画布上为节点添加只读讨论注释，注释会进入后续模型上下文。

## 环境要求

- Linux x64
- Node.js >= 22.13.0
- Docker（执行沙箱任务时需要）
- 可访问模型 API；首次启动会拉取默认工具集镜像

## 安装与启动

### 发布包

```bash
npm install -g attackgraph-<version>.tgz
attackgraph serve
```

`serve` 默认监听 `127.0.0.1:8787`，启动后自动打开浏览器工作台。常用选项：

```bash
attackgraph serve --port 8787 --runs-dir ./runs --no-open
```

| 选项                  | 说明                                               |
| --------------------- | -------------------------------------------------- |
| `--port <端口>`       | 监听端口，默认 `8787`                              |
| `--runs-dir <目录>`   | 任务快照目录，默认 `./runs`                        |
| `--tools-file <文件>` | 工具目录覆盖文件，默认 `./.attackgraph/tools.json` |
| `--db <路径>`         | 全局漏洞索引数据库路径                             |
| `--no-open`           | 不自动打开浏览器                                   |
| `--ui-dir <目录>`     | 指定前端构建产物                                   |
| `--skills-dir <目录>` | 指定技能包目录                                     |

### 从源码运行

```bash
pnpm install
pnpm build
node packages/cli/dist/main.js serve

# 或者构建可全局安装的发布包
pnpm package
npm install -g packages/release/dist/attackgraph-<version>.tgz
```

## 首次配置

首次启动会创建 `~/.config/attackgraph/`，复制可编辑的技能包，并提示配置模型与沙箱镜像。所有配置写入 `~/.config/attackgraph/config.yaml`（权限 `600`）：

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
- 配置目录可用 `ATTACKGRAPH_CONFIG_DIR` 覆盖。

模型连接只从该文件读取，不读取环境变量或 `.env`。

## 创建任务

编写任务配置：

```yaml
version: 1
task:
  name: example-assessment
  targets:
    - https://example.com
  mode: single # single | multi
  model: deepseek/deepseek-flash
  sandbox:
    image: gammer0/attackgraph-toolset:latest # 可省略，沿用全局配置
```

提交任务：

```bash
attackgraph task create --config ./attackgraph-task.yaml
```

任务创建后立即开始执行，可在工作台中暂停、恢复、取消或删除。`task.model` 支持 `deepseek/<model>`、`openai/<model>` 与 `openai-compatible/<model>`。`targets` 只用于提示词与报告语义，不作为运行期访问限制。

## 工具集镜像

默认镜像 `gammer0/attackgraph-toolset:latest` 会在首次使用沙箱时自动拉取，本地已存在则直接使用。

- 使用其他镜像：修改 `config.yaml` 的 `sandbox.image`，或为单个任务设置 `task.sandbox.image`。
- 镜像内已固化 nuclei 模板与常用字典，运行期扫描不需要访问 GitHub。
- 镜像默认用户为 uid 1000 的 `pentester`；若宿主进程 uid 不同，挂载到容器的 `/workspace` 可能不可写。
- 自定义工具集可基于 `docker/toolset/Dockerfile` 构建，构建方式见该目录与 `scripts/build-toolset.sh`。

## 工具目录（可选）

默认读取镜像内的 `/opt/attackgraph/tools.json`。如需为当前工作目录追加或调整工具说明，可创建 `.attackgraph/tools.json`：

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

该文件对所有任务生效，并以只读方式挂载进容器。目录只用于提示词展示，实际调用仍由 Agent 通过 `run_command` 组合执行。目录格式非法会导致任务启动失败。

## 数据位置

- 任务快照：`./runs/<task-id>/`，包含事件日志、攻击图、任务总结、漏洞报告与导出文件；删除任务时整目录删除。
- 全局漏洞索引：默认 `~/.local/share/attackgraph/attackgraph.db`，可用 `ATTACKGRAPH_DB_PATH` 或 `--db` 覆盖。
- 全局配置与技能包：`~/.config/attackgraph/`。
- 用 `attackgraph index scan` 可将已有任务快照导入全局漏洞索引。

## 运行说明

- 本地后端只监听 loopback 地址，浏览器是唯一客户端。
- 每个任务使用独立的 Docker 容器与非 internal bridge 网络，容器直接访问目标；容器是唯一的执行边界。
- 未配置沙箱镜像时不会注册任何动作工具，也不会回退到宿主执行。
- 任务、Agent 与沙箱数量不设上限，由宿主资源控制。
