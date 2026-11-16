# Third-Party Notices

本项目为独立实现。以下项目仅作为架构、信息结构或 UX 的参考：

- **Strix**（Apache-2.0，<https://github.com/usestrix/strix>）：参考其任务产出物目录、任务总结与漏洞报告的信息结构与字段设计。未复制源码或文案；如后续复用任何代码或文本，将按 Apache-2.0 保留 LICENSE/NOTICE 与归属说明。
- **ELK / elkjs 0.12.1**（EPL-2.0 OR GPL-3.0-or-later，本项目按 EPL-2.0 使用）：分层布局引擎依赖。
- **React Flow / @xyflow/react 12.12.1**（MIT）：前端画布。
- **OpenAI Agents SDK (JS/TS) 0.22.0**（MIT）：Agent 运行时。

## 发布包分发的运行时依赖

`npm pack` 产物把后端依赖打入 `dist/main.cjs`，并把前端依赖编译进 `web/assets/*`。随包分发的主要第三方组件：

| 组件                                                                 | 版本                  | 许可                                                 |
| -------------------------------------------------------------------- | --------------------- | ---------------------------------------------------- |
| `@openai/agents`（含 agents-core / agents-openai / agents-realtime） | 0.22.0                | MIT                                                  |
| `openai`                                                             | 7.57.0                | Apache-2.0                                           |
| `dockerode` / `docker-modem` / `@balena/dockerignore`                | 5.0.1 / 5.0.7 / 1.0.2 | Apache-2.0                                           |
| `ssh2`                                                               | 1.17.0                | MIT                                                  |
| `ws`                                                                 | 8.23.0                | MIT                                                  |
| `zod`                                                                | 4.6.7                 | MIT                                                  |
| `yaml`                                                               | 2.9.1                 | ISC                                                  |
| `elkjs`                                                              | 0.12.1                | EPL-2.0 OR GPL-3.0-or-later（本项目按 EPL-2.0 使用） |
| `react` / `react-dom`                                                | 19.3.1                | MIT                                                  |
| `@xyflow/react`                                                      | 12.12.1               | MIT                                                  |
| `react-markdown` / `remark-gfm`                                      | 10.1.0 / 4.0.1        | MIT                                                  |

完整传递依赖与许可可用 `pnpm licenses list --prod` 复核；各依赖的完整许可文本以其发布包内的 LICENSE 文件为准。`cpu-features`、`bufferutil`、`utf-8-validate`、`web-worker` 及 `.node` 原生扩展不随包分发，缺失时相关依赖回退到纯 JavaScript 路径。
