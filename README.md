# AttackGraph

图原生的垂直渗透 Agent —— 桌面客户端。

把每一步判断、证据与结论写入追加式事件日志，实时投影为可查看、可导出的攻击图；任务在独立 Docker 沙箱中由 root Agent 协调子 Agent 执行，并生成任务总结与漏洞报告。

界面为 IDE 式三栏布局：左侧任务与漏洞栏，中间推理画布与资产视图，右侧常驻对话区。前后端通过 Electron IPC 通信，不监听任何 TCP 端口。

## 快速开始

**使用**：运行 `AttackGraph Setup 0.1.0.exe` 安装，首次启动后配置模型 API Key。详见 [USAGE.md](USAGE.md)。

**构建**：`corepack pnpm install && corepack pnpm package`，产物在 `packages/desktop/release/`。详见 [BUILD.md](BUILD.md)。

## 环境要求

- Windows 10+（x64）
- Docker Desktop（运行任务必需）
- 可访问模型 API

## 文档

| 文档                                                       | 内容                       |
| ---------------------------------------------------------- | -------------------------- |
| [USAGE.md](USAGE.md)                                       | 安装、配置、界面与任务操作 |
| [BUILD.md](BUILD.md)                                       | 开发环境、构建、打包与测试 |
| [docs/architecture.md](docs/architecture.md)               | 整体架构与数据流           |
| [docs/prompt-optimization.md](docs/prompt-optimization.md) | 提示词设计与优化           |
| [IMPLEMENTATION.md](IMPLEMENTATION.md)                     | 实现细节                   |
| [DESIGN.md](DESIGN.md)                                     | 设计说明                   |
