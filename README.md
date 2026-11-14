# AttackGraph v1.0

图原生的垂直渗透 Agent（graph-native vertical pentest agent）。

- 设计冻结与决策：`DESIGN.md` 附录 F（尤其 F.8）
- 实现拆分与工作包：`IMPLEMENTATION.md`

## 技术栈

- 全栈 TypeScript / Node 22 LTS
- pnpm workspaces（`packages/*`）
- Agent 运行时：`@openai/agents`（TS）
- 布局：Node + 固定版本 `elkjs`，服务端布局缓存
- 前端：React + React Flow（只读交互）
- 校验 / 测试：zod、Vitest、Playwright（后续引入）

## 包结构

| 包                     | 职责                                         |
| ---------------------- | -------------------------------------------- |
| `@attackgraph/shared`  | 类型、zod schema、常量、错误模型             |
| `@attackgraph/core`    | 事件日志、投影、本体、refs、规则、summary    |
| `@attackgraph/layout`  | elkjs 封装、布局缓存                         |
| `@attackgraph/reports` | 任务总结、漏洞报告、CSV/JSON/SARIF、coverage |
| `@attackgraph/sandbox` | Docker、shell、浏览器、范围校验              |
| `@attackgraph/agent`   | Agent 运行时、单/多 Agent、工具、提示词      |
| `@attackgraph/server`  | 任务管理、HTTP/SSE、本地控制面               |
| `@attackgraph/ui`      | React + React Flow + 任务控制台              |
| `@attackgraph/cli`     | `serve` / `task create`                      |

依赖方向以 `IMPLEMENTATION.md` §1 为准，禁止反向或循环依赖。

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
```

## 状态

M1–M7 已完成：核心图/布局/服务/Agent/报告/UI 全链路可用；正在推进 M8 集成与加固。
