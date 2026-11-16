# AttackGraph 人工配置与提示词清单

> 盘点日期：2026-11-16
> 范围：仓库内需要人工填写、人工修改的配置文件与提示词。所有链接均为相对路径，可在支持 Markdown 的编辑器中直接跳转；行号锚点（`#L<行号>`）适用于 GitHub / VS Code 预览。

## 目录

- [一、必须人工配置](#一必须人工配置不填跑不起来)
- [二、按需人工配置](#二按需人工配置运行策略)
- [三、提示词](#三提示词需人工编写修改)
- [四、开发与 CI 配置](#四开发与-ci-配置一般不修改)
- [五、缺口与注意事项](#五缺口与注意事项)
- [六、快速跳转索引](#六快速跳转索引)

---

## 一、必须人工配置（不填跑不起来）

| 文件                                                                         | 需要人工做什么                    | 关键代码 / 说明                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`.env`](.env)（由 [`.env.example`](.env.example) 复制）                     | 填模型密钥                        | `DEEPSEEK_API_KEY` 或 `OPENAI_API_KEY`；可选 `ATTACKGRAPH_MODEL_BASE_URL`（默认 `https://api.deepseek.com/v1`）。文件已被 `.gitignore` 忽略，仓库只保留示例。见 [`.env.example`](.env.example#L1-L16)、[`packages/cli/src/env.ts`](packages/cli/src/env.ts#L1-L16)                                                             |
| `~/.config/attackgraph/.env`（发布包首次启动自动生成）                       | 填模型密钥、Base URL 与工具集镜像 | 首次 `attackgraph serve` 交互式写入，权限 600；已配置 API Key 但未指定镜像时会自动写入默认镜像。之后可直接编辑。已存在的进程环境变量优先于该文件。见 [`packages/cli/src/bootstrap.ts`](packages/cli/src/bootstrap.ts)                                                                                                          |
| `~/.config/attackgraph/skills/`（发布包首次启动自动生成）                    | 按需修改技能包                    | 首次启动从包内 `skills/` 复制，之后可自由编辑；再次启动不会覆盖已有文件。发布包内默认技能仍来自 [`packages/agent/skills/`](packages/agent/skills/)。`ATTACKGRAPH_SKILLS_DIR` 与 `--skills-dir` 可覆盖路径。                                                                                                                    |
| `attackgraph-task.yaml`（需新建，模板见 [`README.md`](README.md#L111-L129)） | 每个任务手写                      | 必填 `task.name`、`task.targets`、`task.mode`（`single` / `multi`）、`task.model`；可选 `description`、`budget`、`concurrency`、`sandbox`。Schema 见 [`packages/shared/src/config.ts`](packages/shared/src/config.ts#L41-L63)，示例见 [`README.md`](README.md#L111-L129)                                                       |
| 沙箱镜像（三级优先级）                                                       | 按需覆盖                          | 首次启动默认写入 `attackgraph/attackgraph-toolset:latest`；`task.sandbox.image` 或 `ATTACKGRAPH_TOOLSET_IMAGE` 可覆盖。显式设置空值时不注册动作工具，也不存在宿主侧回退。见 [`packages/cli/src/bootstrap.ts`](packages/cli/src/bootstrap.ts)、[`packages/server/src/agent-executor.ts`](packages/server/src/agent-executor.ts) |
| [`docker/toolset/Dockerfile`](docker/toolset/Dockerfile)                     | 构建镜像前确认版本                | `BASE_IMAGE`（默认 `ghcr.io/usestrix/strix-sandbox:1.3.0`，[`Dockerfile:3`](docker/toolset/Dockerfile#L3)）、`NUCLEI_TEMPLATES_VERSION`（默认 `v10.5.2`，[`Dockerfile:11`](docker/toolset/Dockerfile#L11)）。修改后需重新执行 `pnpm build:toolset`                                                                             |
| [`scripts/build-toolset.sh`](scripts/build-toolset.sh)                       | 构建参数与代理                    | 可用 `ATTACKGRAPH_TOOLSET_IMAGE`、`ATTACKGRAPH_TOOLSET_BASE_IMAGE`、`NUCLEI_TEMPLATES_VERSION` 覆盖；脚本会自动转发非 loopback 的 `HTTP(S)_PROXY`。见 [`scripts/build-toolset.sh:5-7`](scripts/build-toolset.sh#L5-L7)、[`scripts/build-toolset.sh:29-45`](scripts/build-toolset.sh#L29-L45)                                   |

### 模型 provider 的硬编码默认值

- 默认 provider：`openai`，见 [`packages/agent/src/model.ts:10`](packages/agent/src/model.ts#L10)
- DeepSeek 默认地址：`https://api.deepseek.com/v1`，见 [`packages/agent/src/model.ts:11`](packages/agent/src/model.ts#L11)
- 支持 `openai/<model>`、`openai-compatible/<model>`、`deepseek/<model>`，见 [`packages/agent/src/model.ts:52-104`](packages/agent/src/model.ts#L52-L104)
- 默认预算：`max_usd: 20`、`max_turns: 200`，见 [`packages/shared/src/config.ts:13`](packages/shared/src/config.ts#L13)
- 默认并发：`max_agents: 4`、`max_sandboxes: 2`，见 [`packages/shared/src/config.ts:22-25`](packages/shared/src/config.ts#L22-L25)

---

## 二、按需人工配置（运行策略）

| 文件 / 位置                                                                                                                                                                                                                                                                                      | 内容                                                                                                                                         | 生效方式                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `~/.config/attackgraph/config.yaml`                                                                                                                                                                                                                                                              | `profiles`（可复用 budget / concurrency）与全局 `limits`（`max_concurrent_tasks` / `max_total_agents` / `max_total_sandboxes`）              | 每次 `serve` / `task create` 读取；路径由 [`packages/cli/src/config.ts`](packages/cli/src/config.ts) 决定，`ATTACKGRAPH_CONFIG_DIR` 可改配置目录，`XDG_CONFIG_HOME` 次之。Schema 见 [`packages/shared/src/config.ts:84-97`](packages/shared/src/config.ts#L84-L97) |
| `attackgraph-task.yaml` 的 `sandbox.env` / `sandbox.extra_hosts`                                                                                                                                                                                                                                 | 注入沙箱容器的环境变量、Docker `--add-host` 条目                                                                                             | 创建容器时生效。Schema 见 [`packages/shared/src/config.ts:30-38`](packages/shared/src/config.ts#L30-L38)                                                                                                                                                           |
| `.attackgraph/tools.json`（应用工作目录）                                                                                                                                                                                                                                                        | 覆盖镜像内工具目录（`version` + `tools[].name/description/usage`）；同文件只读挂载到每个任务容器；`serve --tools-file` 可改路径              | 工作目录级、对所有任务生效；任务创建时读取并严格校验，任何失败都会让任务启动失败；目录仅渲染进提示词                                                                                                                                                               |
| [`docker/toolset/tools.json`](docker/toolset/tools.json)                                                                                                                                                                                                                                         | 镜像内置的 11 个 CLI 目录：`nmap`、`ffuf`、`nuclei`、`curl`、`jq`、`nc`、`dig`、`sqlmap`、`python3`、`wget`、`openssl`；含单行说明与用法示例 | 修改后需重建镜像；运行期只从镜像或工作目录覆盖文件读取                                                                                                                                                                                                             |
| [`docker/toolset/wordlists/common.txt`](docker/toolset/wordlists/common.txt)、[`api.txt`](docker/toolset/wordlists/api.txt)、[`params.txt`](docker/toolset/wordlists/params.txt)                                                                                                                 | ffuf 字典                                                                                                                                    | 修改后需重建镜像                                                                                                                                                                                                                                                   |
| [`packages/agent/skills/toolset/SKILL.md`](packages/agent/skills/toolset/SKILL.md)、[`web-recon/SKILL.md`](packages/agent/skills/web-recon/SKILL.md)、[`web-injection/SKILL.md`](packages/agent/skills/web-injection/SKILL.md)、[`web-authz/SKILL.md`](packages/agent/skills/web-authz/SKILL.md) | 技能 frontmatter（`name` / `description` / `tools`）与正文；`toolset` 提供镜像 CLI 调用配方                                                  | 目录名必须等于 frontmatter `name`，正文不能为空；加载逻辑见 [`packages/agent/src/skills.ts:38-120`](packages/agent/src/skills.ts#L38-L120)                                                                                                                         |
| [`packages/agent/skills/`](packages/agent/skills/)                                                                                                                                                                                                                                               | 新增技能时创建 `<name>/SKILL.md`                                                                                                             | 启动时由 `SkillRegistry` 全量加载，见 [`packages/agent/src/skills.ts:81-137`](packages/agent/src/skills.ts#L81-L137)。发布包首次启动会复制到 `~/.config/attackgraph/skills/`，之后以该目录为准                                                                     |

### CLI 运行参数（非文件，但需人工决定）

| 参数                                             | 默认值                                                                    | 代码位置                                                                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `serve --port`                                   | `8787`                                                                    | [`packages/cli/src/client.ts:3`](packages/cli/src/client.ts#L3)                                                        |
| `--runs-dir` / `ATTACKGRAPH_RUNS_DIR`            | `./runs`                                                                  | [`packages/cli/src/serve.ts:36-38`](packages/cli/src/serve.ts#L36-L38)                                                 |
| `serve --tools-file`                             | `./.attackgraph/tools.json`                                               | [`packages/cli/src/serve.ts`](packages/cli/src/serve.ts)                                                               |
| `serve --ui-dir` / `ATTACKGRAPH_UI_DIR`          | 源码树 `packages/ui/dist/web`；发布包内为 `web/`                          | [`packages/cli/src/serve.ts`](packages/cli/src/serve.ts)、[`packages/cli/src/cli.ts`](packages/cli/src/cli.ts)         |
| `serve --skills-dir` / `ATTACKGRAPH_SKILLS_DIR`  | 源码树 `packages/agent/skills`；发布包默认 `~/.config/attackgraph/skills` | [`packages/cli/src/cli.ts`](packages/cli/src/cli.ts)、[`packages/cli/src/bootstrap.ts`](packages/cli/src/bootstrap.ts) |
| `serve --no-open`                                | 不自动打开浏览器；仅在 stdout 为 TTY 且非 `CI` 时默认打开                 | [`packages/cli/src/serve.ts`](packages/cli/src/serve.ts)                                                               |
| `ATTACKGRAPH_CONFIG_DIR`                         | `~/.config/attackgraph`（其次 `XDG_CONFIG_HOME`）                         | [`packages/cli/src/config.ts`](packages/cli/src/config.ts)                                                             |
| `--db` / `ATTACKGRAPH_DB_PATH`                   | `~/.local/share/attackgraph/attackgraph.db`                               | [`packages/server/src/vuln-index.ts:26-37`](packages/server/src/vuln-index.ts#L26-L37)                                 |
| `ATTACKGRAPH_API_URL`                            | `http://127.0.0.1:8787`（UI Vite 代理目标）                               | [`packages/ui/vite.config.ts:5`](packages/ui/vite.config.ts#L5)                                                        |
| `--config`                                       | `./attackgraph-task.yaml`                                                 | [`packages/cli/src/config.ts:24`](packages/cli/src/config.ts#L24)                                                      |
| `ATTACKGRAPH_MODEL_BASE_URL` / `OPENAI_BASE_URL` | DeepSeek 官方地址或 OpenAI 默认                                           | [`packages/agent/src/model.ts:59`](packages/agent/src/model.ts#L59)                                                    |

---

## 三、提示词（需人工编写 / 修改）

| 位置                                                                                               | 内容                                                                                                 | 影响范围                                                                                                      |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| [`packages/agent/src/prompts.ts:20-38`](packages/agent/src/prompts.ts#L20-L38)                     | `RECORDING_RULES`：何时记录、不该记录、粒度规则                                                      | 所有 agent 的记录行为                                                                                         |
| [`packages/agent/src/prompts.ts:41-49`](packages/agent/src/prompts.ts#L41-L49)                     | `GRAPH_DISCIPLINE`：绘图纪律、边标签、running 收尾、`refs` 约束                                      | 所有 agent 的建图行为                                                                                         |
| [`packages/agent/src/prompts.ts:51-55`](packages/agent/src/prompts.ts#L51-L55)                     | `SUMMARY_RULES`：任务总结与阶段软检查                                                                | 所有 agent 的收尾行为                                                                                         |
| [`packages/agent/src/prompts.ts:57-63`](packages/agent/src/prompts.ts#L57-L63)                     | `PROHIBITIONS`：禁止项                                                                               | 所有 agent                                                                                                    |
| [`packages/agent/src/prompts.ts:90-180`](packages/agent/src/prompts.ts#L90-L180)                   | `buildSystemPrompt`：任务、目标、模式、chain、多 Agent 协调、子 Agent 边界、跨链回执、工具说明、语言 | root agent 与 subagent 的系统提示词                                                                           |
| [`packages/agent/src/prompts.ts:207-247`](packages/agent/src/prompts.ts#L207-L247)                 | `buildTaskStartPrompt`：Web CTF 工作流（侦察 → 认证 → 输入验证 → 深入利用 → 成果 → 收尾）            | 新任务首轮用户提示词                                                                                          |
| [`packages/agent/src/prompts.ts:238-248`](packages/agent/src/prompts.ts#L238-L248)                 | `buildTaskResumePrompt`：暂停 / 恢复后的上下文重建说明                                               | 恢复任务时                                                                                                    |
| [`packages/agent/src/checkpoints.ts:45-97`](packages/agent/src/checkpoints.ts#L45-L97)             | 自动注入的图上下文格式（注释、running、孤立节点、总结、跨 chain 引用、最近节点）                     | 每次模型调用                                                                                                  |
| [`packages/agent/src/checkpoints.ts:100-126`](packages/agent/src/checkpoints.ts#L100-L126)         | 记录检查点、阶段检查点（软提醒）                                                                     | 每次模型调用追加注入                                                                                          |
| [`packages/agent/src/agent-loop.ts:83-91`](packages/agent/src/agent-loop.ts#L83-L91)               | `PAUSE_INSTRUCTION`：暂停时必须执行                                                                  | 暂停时的追加指令                                                                                              |
| [`packages/agent/src/note-discussion.ts:243-275`](packages/agent/src/note-discussion.ts#L243-L275) | `buildUserProxyInstructions`：注释问答代理的硬性约束与回答结构                                       | 注释弹窗只读讨论                                                                                              |
| [`packages/agent/src/note-discussion.ts`](packages/agent/src/note-discussion.ts#L55)               | `NOTE_DISCUSSION_OPENING_PROMPT`：注释弹窗首轮问题                                                   | 注释弹窗首轮                                                                                                  |
| [`packages/agent/src/communication.ts:370-373`](packages/agent/src/communication.ts#L370-L373)     | 待处理通信注入块格式                                                                                 | agent 间通信                                                                                                  |
| `attackgraph-task.yaml` 的 `task.description`                                                      | 自由文本（凭据、hint、token、任务边界），上限 4000 字符                                              | 注入 start / resume 提示词，Schema 见 [`packages/shared/src/config.ts:46`](packages/shared/src/config.ts#L46) |

> 提示词有对应测试： [`prompts.test.ts`](packages/agent/src/prompts.test.ts)、[`skills.test.ts`](packages/agent/src/skills.test.ts)、[`note-discussion.test.ts`](packages/agent/src/note-discussion.test.ts)。修改提示词后需同步检查关键词断言。

---

## 四、开发与 CI 配置（一般不修改）

| 文件                                                                         | 用途                                                                                                     |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [`package.json`](package.json)                                               | workspace 脚本：`build` / `lint` / `test` / `test:e2e` / `build:toolset` / `package` / `test:package` 等 |
| [`packages/release/`](packages/release/)                                     | 发布包构建：esbuild 单文件 bundle + UI/skills 资源 + `npm pack`                                          |
| [`scripts/package-e2e.sh`](scripts/package-e2e.sh)                           | 临时全局安装发布包并冒烟同源 UI/API                                                                      |
| [`pnpm-workspace.yaml`](pnpm-workspace.yaml)                                 | pnpm workspace 定义                                                                                      |
| [`tsconfig.base.json`](tsconfig.base.json)、[`tsconfig.json`](tsconfig.json) | TypeScript 基础配置与 project references                                                                 |
| [`biome.json`](biome.json)                                                   | lint / format 规则                                                                                       |
| [`vitest.config.ts`](vitest.config.ts)                                       | 单元测试配置                                                                                             |
| [`playwright.config.ts`](playwright.config.ts)                               | E2E 端口、`webServer`、浏览器项目                                                                        |
| [`.editorconfig`](.editorconfig)                                             | 编辑器风格                                                                                               |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml)                       | CI：install → lint → build → test                                                                        |
| [`fixtures/web-ctf-lab/README.md`](fixtures/web-ctf-lab/README.md)           | 本地靶场；`CTF_PORT`（默认 8080）、`CTF_FLAG`（默认 `POCTF{w3b_ctf_l4b}`）                               |

### 测试专用环境变量

| 变量                        | 用途                                               | 位置                                                                                                 |
| --------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `ATTACKGRAPH_DOCKER_TESTS`  | 开启 Docker 集成测试                               | [`package.json`](package.json#L20)                                                                   |
| `ATTACKGRAPH_DOCKER_IMAGE`  | Docker 测试镜像                                    | [`packages/sandbox/src/docker.integration.test.ts`](packages/sandbox/src/docker.integration.test.ts) |
| `ATTACKGRAPH_E2E_PORT`      | Playwright 后端端口                                | [`playwright.config.ts`](playwright.config.ts#L18)                                                   |
| `ATTACKGRAPH_API_URL`       | UI 代理目标                                        | [`packages/ui/vite.config.ts`](packages/ui/vite.config.ts#L5)                                        |
| `ATTACKGRAPH_TOOLSET_IMAGE` | 未配置 `task.sandbox.image` 时使用的默认工具集镜像 | [`packages/server/src/agent-executor.ts`](packages/server/src/agent-executor.ts)                     |

---

## 五、缺口与注意事项

1. **`significance.yaml` 在当前 TS 版本未实现。**
   [`DESIGN.md` §9](DESIGN.md#L485) 将其定义为「唯一的人工策略层」（人工编写命中规则生成 milestone，路径 `<data_root>/<chain>/significance.yaml`），但 `packages/**/src` 中只有 `significance` 字段，没有加载、校验或求值逻辑；仅旧版 Python 实现见 [`legacy/python/src/attackgraph/rules.py`](legacy/python/src/attackgraph/rules.py#L1)。若按设计沿用，需要人工编写，但目前不会生效。

2. **所有配置均为文件式，没有 UI 配置页。**
   `.env` 与 `runs/` 均被 [`.gitignore`](.gitignore) 忽略，部署时需单独准备。发布包首次启动提供交互式命令行向导（模型 provider、密钥、Base URL、镜像），结果仍写入文件；非交互环境（无 TTY）不会提问，需要预先设置环境变量或手工创建 `~/.config/attackgraph/.env`。

3. **镜像默认用户为 uid 1000。**
   宿主进程 uid 不同时，bind mount 的 `/workspace` 可能不可写，见 [`README.md`](README.md#L201)。

4. **工具清单属于信任边界。**
   `tools.json` 只能来自镜像或应用工作目录的 `.attackgraph/tools.json`（只读挂载，`--tools-file` 可改路径）；该文件对所有任务生效，JSON 或字段校验失败会让任务启动失败，不会降级，见 [`README.md`](README.md#L85)。

5. **修改配置后的验证顺序。**
   仓库约定：`pnpm lint` → `pnpm build` → `pnpm test`；镜像改动额外执行 `pnpm build:toolset` 与 `pnpm test:toolset`。

---

## 六、快速跳转索引

### 源码

- [`packages/agent/src/prompts.ts`](packages/agent/src/prompts.ts) — 系统提示词与任务提示词
- [`packages/agent/src/skills.ts`](packages/agent/src/skills.ts) — 技能加载与校验
- [`packages/agent/src/checkpoints.ts`](packages/agent/src/checkpoints.ts) — 图上下文与检查点注入
- [`packages/agent/src/agent-loop.ts`](packages/agent/src/agent-loop.ts) — Agent 循环与暂停指令
- [`packages/agent/src/model.ts`](packages/agent/src/model.ts) — 模型 provider 与密钥解析
- [`packages/agent/src/note-discussion.ts`](packages/agent/src/note-discussion.ts) — 注释讨论提示词
- [`packages/agent/src/communication.ts`](packages/agent/src/communication.ts) — 跨 Agent 通信注入
- [`packages/shared/src/config.ts`](packages/shared/src/config.ts) — 任务 / 沙箱 / 全局配置 Schema
- [`packages/cli/src/config.ts`](packages/cli/src/config.ts) — 配置合并优先级与路径
- [`packages/cli/src/bootstrap.ts`](packages/cli/src/bootstrap.ts) — 首次启动：配置目录、技能包、API Key、镜像拉取
- [`packages/cli/src/env.ts`](packages/cli/src/env.ts) — `.env` 加载
- [`packages/cli/src/task-create.ts`](packages/cli/src/task-create.ts) — 任务创建流程
- [`packages/cli/src/serve.ts`](packages/cli/src/serve.ts) — 后端启动与运行目录
- [`packages/server/src/agent-executor.ts`](packages/server/src/agent-executor.ts) — 镜像选择与运行时装配
- [`packages/server/src/vuln-index.ts`](packages/server/src/vuln-index.ts) — 全局漏洞索引路径
- [`packages/sandbox/src/tool-catalog.ts`](packages/sandbox/src/tool-catalog.ts) — 工具目录契约、容器路径与校验
- [`packages/ui/vite.config.ts`](packages/ui/vite.config.ts) — UI 代理目标

### 配置与镜像

- [`.env.example`](.env.example) — 密钥模板
- `attackgraph-task.yaml` — 任务配置示例（需自建，模板见 [`README.md`](README.md#L111-L129)）
- [`docker/toolset/Dockerfile`](docker/toolset/Dockerfile) — 工具集镜像
- [`docker/toolset/tools.json`](docker/toolset/tools.json) — 内置工具清单
- [`docker/toolset/wordlists/`](docker/toolset/wordlists/) — ffuf 字典
- [`scripts/build-toolset.sh`](scripts/build-toolset.sh) — 镜像构建脚本
- [`scripts/publish-toolset.sh`](scripts/publish-toolset.sh) — 构建并推送默认镜像 `attackgraph/attackgraph-toolset:latest`
- [`scripts/smoke-toolset.sh`](scripts/smoke-toolset.sh) — 镜像冒烟脚本
- [`packages/agent/skills/`](packages/agent/skills/) — 技能目录
- [`fixtures/web-ctf-lab/README.md`](fixtures/web-ctf-lab/README.md) — 本地靶场

### 文档与运行产物

- [`README.md`](README.md) — 快速开始、API、运行期目录
- [`DESIGN.md`](DESIGN.md) — 设计文档（含 §9 显著性规则）
- [`IMPLEMENTATION.md`](IMPLEMENTATION.md) — 实现说明
- [`WORKLIST.md`](WORKLIST.md) — 当前工作清单
- [`runs/`](runs/) — 任务运行产物（gitignored）
