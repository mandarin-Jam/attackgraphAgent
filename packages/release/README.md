# AttackGraph

图原生的垂直渗透 Agent。本包包含本地后端、内置 Web 工作台与命令行，前端与 API 由同一进程同源提供。

## 环境要求

- Linux x64、macOS，或 Windows（Windows 使用 Docker Desktop 的 Linux 容器）
- Node.js >= 22.13.0
- Docker（执行沙箱任务时需要）
- 沙箱镜像：首次启动会使用默认镜像 `gammer0/attackgraph-toolset:latest` 并尝试拉取；可用 `~/.config/attackgraph/config.yaml` 的 `sandbox.image` 或任务的 `task.sandbox.image` 覆盖

## 安装与启动

从 [GitHub Releases](https://github.com/mandarin-Jam/attackgraphAgent/releases) 下载 `attackgraph-<version>.tgz`，然后全局安装并启动：

```bash
npm install -g ./attackgraph-<version>.tgz
attackgraph
```

启动后会：

1. 创建 `~/.config/attackgraph/` 与空的 `skills/`；
2. 首次启动时交互式配置模型 provider、API Key（输入不回显）与 Base URL，以及沙箱镜像；模型与镜像都写入 `~/.config/attackgraph/config.yaml`（权限 600）；
3. 尝试拉取沙箱镜像，随后启动后端，并在终端为 TTY 时打开默认浏览器访问工作台。

技能包与工具目录都只从 `~/.config/attackgraph/` 读取，发布包不再内置或复制这些文件；没有技能包时仍可创建不绑定技能的通用子 Agent。

`attackgraph` 默认监听 `127.0.0.1:8787`；如需换端口使用 `attackgraph --port <端口>`。

先启动服务：

```bash
attackgraph
```

再在另一个终端运行内置演示：

```bash
attackgraph test
```

`attackgraph test` 不接受参数，会复用已启动的服务，只启停内置 Web CTF 靶场，并在前台展示演示任务状态；任务结束后停止靶场，不停止 AttackGraph 服务。

首次启动之后，可直接编辑 `~/.config/attackgraph/config.yaml` 修改模型连接（`model.provider` / `model.api_key` / `model.base_url`）与默认镜像（`sandbox.image`）；任务配置仍使用当前工作目录下的 `attackgraph-task.yaml`。

工具目录默认不存在。运行以下命令从沙箱镜像导出到 `~/.config/attackgraph/tools.json`：

```bash
attackgraph tools sync
```

已存在时加 `--force` 覆盖。

如需更换或清除已保存的 API Key：

```bash
attackgraph config reset-api-key
```

该命令只清除 `model.api_key`，保留 provider、base_url 与沙箱配置；下次启动时会提示重新输入。

## 数据位置

- 任务快照：`./runs/<task-id>/`（当前工作目录）
- 全局配置与技能：`~/.config/attackgraph/`；Windows 默认 `%APPDATA%\attackgraph\`
- 全局漏洞索引：`~/.local/share/attackgraph/attackgraph.db`；Windows 默认 `%LOCALAPPDATA%\attackgraph\attackgraph.db`

## 卸载与清理

npm 7+ 不会执行卸载生命周期脚本，需要先清理数据：

```bash
attackgraph uninstall --yes
npm uninstall -g attackgraph
```

该命令删除配置、数据库与任务快照，**保留 Docker 镜像 `gammer0/attackgraph-toolset:latest`**。

完整文档见仓库 README。
