# AttackGraph

图原生的垂直渗透 Agent。本包包含本地后端、内置 Web 工作台与命令行，前端与 API 由同一进程同源提供。

## 环境要求

- Linux x64
- Node.js >= 22.13.0
- Docker（执行沙箱任务时需要）
- 沙箱镜像：首次启动会使用默认镜像 `attackgraph/attackgraph-toolset:latest` 并尝试拉取；可用 `~/.config/attackgraph/config.yaml` 的 `sandbox.image` 或任务的 `task.sandbox.image` 覆盖

## 安装与启动

```bash
npm install -g attackgraph-<version>.tgz
attackgraph serve
```

`serve` 会：

1. 创建 `~/.config/attackgraph/`；
2. 把内置技能包复制到 `~/.config/attackgraph/skills/`（已存在则不覆盖，方便手工修改）；
3. 首次启动时交互式配置模型 API Key（写入 `~/.config/attackgraph/.env`，权限 600）与沙箱镜像（写入 `~/.config/attackgraph/config.yaml`）；已配置 Key 但没有 `config.yaml` 时自动使用默认镜像；
4. 尝试拉取沙箱镜像，随后启动后端，并在终端为 TTY 时打开默认浏览器访问工作台。

常用选项：

```bash
attackgraph serve --no-open                 # 不自动打开浏览器
attackgraph serve --port 8787              # 指定端口
attackgraph serve --runs-dir ./runs        # 指定任务快照目录
attackgraph serve --ui-dir <目录>          # 使用其他前端构建产物
attackgraph serve --skills-dir <目录>      # 使用其他技能包目录
```

首次启动之后，可直接编辑 `~/.config/attackgraph/.env` 修改密钥与 Base URL，编辑 `~/.config/attackgraph/config.yaml` 修改默认镜像；任务配置仍使用当前工作目录下的 `attackgraph-task.yaml`。

## 数据位置

- 任务快照：`./runs/<task-id>/`（当前工作目录）
- 全局配置与技能：`~/.config/attackgraph/`
- 全局漏洞索引：`~/.local/share/attackgraph/attackgraph.db`

完整文档见仓库 README。
