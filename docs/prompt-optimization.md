# LLM 提示词优化点与文件索引

基于当前实现整理的提示词可控功能面、优化方向与源码位置。路径相对仓库根目录；`#L` 链接指向当前提交附近的行号，代码变动后可用符号名重新定位。

提示词改动适合解决判断、优先级、表达和策略问题；范围、用量、schema、沙箱隔离等硬约束仍应由代码保证。

## 提示词注入链路

| 环节              | 入口                                                                                           | 说明                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 系统提示词        | [`packages/agent/src/prompts.ts:112`](../packages/agent/src/prompts.ts#L112)                   | 任务、工具、图纪律、禁止项、技能正文的统一组装入口     |
| 系统提示词装配    | [`packages/agent/src/agent-loop.ts:468`](../packages/agent/src/agent-loop.ts#L468)             | 把任务名、目标、技能与工具目录传入 `buildSystemPrompt` |
| 起始 / 恢复提示词 | [`packages/server/src/agent-executor.ts:504`](../packages/server/src/agent-executor.ts#L504)   | 首次执行用 start，暂停后恢复用 resume                  |
| 每轮图上下文      | [`packages/agent/src/agent-loop.ts:200`](../packages/agent/src/agent-loop.ts#L200)             | 每次模型调用注入当前图状态与软检查点                   |
| 消息投递          | [`packages/server/src/agent-executor.ts:508`](../packages/server/src/agent-executor.ts#L508)   | 把待处理通信追加到模型输入                             |
| 技能目录 / 正文   | [`packages/agent/src/skills.ts:84`](../packages/agent/src/skills.ts#L84)                       | root 只见 catalog，subagent 注入完整正文               |
| 动作工具描述      | [`packages/agent/src/shell-tools.ts:97`](../packages/agent/src/shell-tools.ts#L97)             | 工具 description 本身也是提示词                        |
| 注释讨论代理      | [`packages/server/src/note-discussion.ts:136`](../packages/server/src/note-discussion.ts#L136) | 用户代理的指令与冻结上下文                             |
| 暂停指令          | [`packages/agent/src/agent-loop.ts:83`](../packages/agent/src/agent-loop.ts#L83)               | 在下一个模型调用前追加                                 |

## P0：直接影响任务成功率

### 1. 任务 playbook 路由

当前 `buildTaskStartPrompt` 对所有目标都注入同一套 Web CTF 流程。可按 Web、API、网络服务、凭据复用、已知入口深挖等任务类型选择 playbook，并为每个 playbook 明确成功标准、停止条件和禁止动作。

- 起始提示词与固定流程：[`packages/agent/src/prompts.ts:221`](../packages/agent/src/prompts.ts#L221)
- 恢复提示词：[`packages/agent/src/prompts.ts:252`](../packages/agent/src/prompts.ts#L252)
- 能力分支（shell / files / processes）：[`packages/agent/src/prompts.ts:202`](../packages/agent/src/prompts.ts#L202)
- 工作区说明：[`packages/agent/src/prompts.ts:193`](../packages/agent/src/prompts.ts#L193)
- start / resume 选择点：[`packages/server/src/agent-executor.ts:504`](../packages/server/src/agent-executor.ts#L504)
- 任务提示词参数组装：[`packages/server/src/agent-executor.ts:112`](../packages/server/src/agent-executor.ts#L112)
- `task.description` 注入：[`packages/agent/src/prompts.ts:197`](../packages/agent/src/prompts.ts#L197)
- `task.description` schema（最多 4000 字符）：[`packages/shared/src/config.ts:47`](../packages/shared/src/config.ts#L47)
- 文档中的任务配置说明：[`docs/architecture.md:156`](architecture.md#L156)

### 2. 假设—验证—证据判定标准

补充可证伪假设、每类漏洞的最小 PoC 标准、证据等级、`suspicion` 与已确认漏洞的边界，以及深挖或放弃的停止条件。重点是让“不要猜”变成可执行的判定规则。

- 禁止项 / 不得猜测：[`packages/agent/src/prompts.ts:66`](../packages/agent/src/prompts.ts#L66)
- 记录规则：[`packages/agent/src/prompts.ts:29`](../packages/agent/src/prompts.ts#L29)
- 绘图纪律：[`packages/agent/src/prompts.ts:50`](../packages/agent/src/prompts.ts#L50)
- 总结与阶段自检：[`packages/agent/src/prompts.ts:60`](../packages/agent/src/prompts.ts#L60)
- 漏洞报告创建条件：[`packages/agent/src/report-tools.ts:112`](../packages/agent/src/report-tools.ts#L112)
- 报告字段定义：[`packages/reports/src/vulnerability.ts:84`](../packages/reports/src/vulnerability.ts#L84)
- 报告草稿 schema：[`packages/reports/src/vulnerability.ts:121`](../packages/reports/src/vulnerability.ts#L121)
- 图写入工具描述：[`packages/agent/src/graph-tools.ts:409`](../packages/agent/src/graph-tools.ts#L409)
- 图更新工具描述：[`packages/agent/src/graph-tools.ts:416`](../packages/agent/src/graph-tools.ts#L416)
- 图总结工具描述：[`packages/agent/src/graph-tools.ts:422`](../packages/agent/src/graph-tools.ts#L422)
- 每次调用的软检查点：[`packages/agent/src/checkpoints.ts:101`](../packages/agent/src/checkpoints.ts#L101)

### 3. 技能包 SOP

技能 catalog 的 `description` 决定 root 何时选择该技能；技能正文只进入 subagent。两层应分别优化：catalog 写触发条件，正文写前置条件、精确命令、输出解析、失败判据、停止条件与交接要求。

- frontmatter schema：[`packages/agent/src/skills.ts:17`](../packages/agent/src/skills.ts#L17)
- 技能加载与目录名校验：[`packages/agent/src/skills.ts:84`](../packages/agent/src/skills.ts#L84)
- 技能注册表与 catalog：[`packages/agent/src/skills.ts:116`](../packages/agent/src/skills.ts#L116)
- catalog 注入 root 提示词：[`packages/agent/src/prompts.ts:73`](../packages/agent/src/prompts.ts#L73)
- 技能正文注入 subagent：[`packages/agent/src/prompts.ts:100`](../packages/agent/src/prompts.ts#L100)
- subagent 技能装配：[`packages/agent/src/sub-agent-executor.ts:90`](../packages/agent/src/sub-agent-executor.ts#L90)
- root 只拿 catalog：[`packages/server/src/agent-executor.ts:491`](../packages/server/src/agent-executor.ts#L491)
- 默认技能目录：[`packages/agent/src/skills.ts:42`](../packages/agent/src/skills.ts#L42)
- 首次启动复制技能包：[`packages/cli/src/bootstrap.ts:198`](../packages/cli/src/bootstrap.ts#L198)
- 配置目录下的技能目录：[`packages/cli/src/bootstrap.ts:203`](../packages/cli/src/bootstrap.ts#L203)
- 内置技能包来源：[`packages/cli/src/bootstrap.ts:211`](../packages/cli/src/bootstrap.ts#L211)

四个技能包正文：

- [`packages/agent/skills/toolset/SKILL.md:13`](../packages/agent/skills/toolset/SKILL.md#L13)
- [`packages/agent/skills/web-recon/SKILL.md:16`](../packages/agent/skills/web-recon/SKILL.md#L16)
- [`packages/agent/skills/web-injection/SKILL.md:13`](../packages/agent/skills/web-injection/SKILL.md#L13)
- [`packages/agent/skills/web-authz/SKILL.md:13`](../packages/agent/skills/web-authz/SKILL.md#L13)

## P1：交付质量与协作

### 4. 图记录 few-shot 与上下文利用

为“好的动作节点”“应合并的重复节点”“值得记录的失败证据”“不应记录的轮询”补短示例，并明确边标签语义和孤立节点的处理方式。

- 记录规则正反例：[`packages/agent/src/prompts.ts:29`](../packages/agent/src/prompts.ts#L29)
- 绘图纪律与边标签：[`packages/agent/src/prompts.ts:50`](../packages/agent/src/prompts.ts#L50)
- 图上下文格式与优先级：[`packages/agent/src/checkpoints.ts:39`](../packages/agent/src/checkpoints.ts#L39)
- 操作者注释优先注入：[`packages/agent/src/checkpoints.ts:50`](../packages/agent/src/checkpoints.ts#L50)
- 上下文过滤器：[`packages/agent/src/checkpoints.ts:130`](../packages/agent/src/checkpoints.ts#L130)
- 图工具参数 schema：[`packages/agent/src/graph-tools.ts:40`](../packages/agent/src/graph-tools.ts#L40)
- 图工具运行期实现：[`packages/agent/src/graph-tools.ts:275`](../packages/agent/src/graph-tools.ts#L275)

### 5. 漏洞报告字段级 rubric

当前工具描述只说明“何时创建”。可补充标题规范、影响陈述、复现步骤、证据要求、修复建议的具体性要求，以及创建前先 `list` 查重。严重度与 CVSS 必须继续由服务端计算。

- 报告工具描述：[`packages/agent/src/report-tools.ts:112`](../packages/agent/src/report-tools.ts#L112)
- 报告字段 schema：[`packages/reports/src/vulnerability.ts:84`](../packages/reports/src/vulnerability.ts#L84)
- 报告草稿 schema：[`packages/reports/src/vulnerability.ts:121`](../packages/reports/src/vulnerability.ts#L121)
- 总结写作规则：[`packages/agent/src/prompts.ts:60`](../packages/agent/src/prompts.ts#L60)
- 确定性任务总结生成（非提示词控制）：[`packages/reports/src/summary.ts:245`](../packages/reports/src/summary.ts#L245)

### 6. 多 Agent 编排契约

在系统提示词中规定何时派生 subagent、任务书必须包含哪些字段、如何避免重复侦察，以及回执的内容与时机。当前工具描述解释了机制，但没有规定编排策略。

- `create_agent` 工具定义：[`packages/agent/src/multi-agent.ts:224`](../packages/agent/src/multi-agent.ts#L224)
- `create_agent` 工具描述：[`packages/agent/src/multi-agent.ts:235`](../packages/agent/src/multi-agent.ts#L235)
- 任务书参数说明：[`packages/agent/src/multi-agent.ts:225`](../packages/agent/src/multi-agent.ts#L225)
- 多 Agent 模式提示：[`packages/agent/src/prompts.ts:115`](../packages/agent/src/prompts.ts#L115)
- 子 Agent 边界：[`packages/agent/src/prompts.ts:123`](../packages/agent/src/prompts.ts#L123)
- 跨链回执强制规则：[`packages/agent/src/prompts.ts:131`](../packages/agent/src/prompts.ts#L131)
- 技能必填校验：[`packages/agent/src/multi-agent.ts:140`](../packages/agent/src/multi-agent.ts#L140)
- 技能查找与装配：[`packages/agent/src/multi-agent.ts:147`](../packages/agent/src/multi-agent.ts#L147)
- `communicate` 参数 schema：[`packages/agent/src/communication.ts:218`](../packages/agent/src/communication.ts#L218)
- `communicate` 工具描述：[`packages/agent/src/communication.ts:242`](../packages/agent/src/communication.ts#L242)

### 7. 工具选择与错误恢复

补充“场景 → 工具”的映射：一次性命令与持久进程的选择、HTTP 会话保持、大输出裁剪，以及失败分类（瞬时可重试、环境需重建、被阻断需换路径、不可恢复需停止）。

- 工具使用说明：[`packages/agent/src/prompts.ts:159`](../packages/agent/src/prompts.ts#L159)
- 镜像 CLI 目录注入：[`packages/agent/src/prompts.ts:87`](../packages/agent/src/prompts.ts#L87)
- 图工具描述：[`packages/agent/src/graph-tools.ts:409`](../packages/agent/src/graph-tools.ts#L409)
- shell 工具描述：[`packages/agent/src/shell-tools.ts:101`](../packages/agent/src/shell-tools.ts#L101)
- 文件读取描述：[`packages/agent/src/shell-tools.ts:112`](../packages/agent/src/shell-tools.ts#L112)
- 文件写入描述：[`packages/agent/src/shell-tools.ts:124`](../packages/agent/src/shell-tools.ts#L124)
- 持久进程启动描述：[`packages/agent/src/process-tools.ts:78`](../packages/agent/src/process-tools.ts#L78)
- 写入 stdin 描述：[`packages/agent/src/process-tools.ts:95`](../packages/agent/src/process-tools.ts#L95)
- 读取进程输出描述：[`packages/agent/src/process-tools.ts:101`](../packages/agent/src/process-tools.ts#L101)
- 停止进程描述：[`packages/agent/src/process-tools.ts:107`](../packages/agent/src/process-tools.ts#L107)

## P2：体验与鲁棒性

### 8. 操作者注释讨论代理

明确“什么情况下该转交”：纯问答不转交，出现新方向、指令或约束才转交；转交时保留来源注释；歧义时先向操作者确认。回答结构可进一步收敛。

- 开场提示词：[`packages/agent/src/note-discussion.ts:55`](../packages/agent/src/note-discussion.ts#L55)
- 冻结上下文构建：[`packages/agent/src/note-discussion.ts:123`](../packages/agent/src/note-discussion.ts#L123)
- 用户代理硬约束与回答结构：[`packages/agent/src/note-discussion.ts:243`](../packages/agent/src/note-discussion.ts#L243)
- 转交固定目标与 refs：[`packages/agent/src/note-discussion.ts:348`](../packages/agent/src/note-discussion.ts#L348)
- 服务端组装讨论请求：[`packages/server/src/note-discussion.ts:136`](../packages/server/src/note-discussion.ts#L136)
- 首轮消息注入：[`packages/server/src/note-discussion.ts:138`](../packages/server/src/note-discussion.ts#L138)

### 9. 暂停与恢复

在恢复提示词中要求模型显式说明哪些会话需要重建、哪些步骤已确认无需重复、下一步是什么，减少恢复后的重复动作。

- 暂停指令：[`packages/agent/src/agent-loop.ts:83`](../packages/agent/src/agent-loop.ts#L83)
- 暂停过滤器：[`packages/agent/src/agent-loop.ts:101`](../packages/agent/src/agent-loop.ts#L101)
- 恢复提示词：[`packages/agent/src/prompts.ts:252`](../packages/agent/src/prompts.ts#L252)
- 恢复时的 start / resume 选择：[`packages/server/src/agent-executor.ts:503`](../packages/server/src/agent-executor.ts#L503)

### 10. 任务说明模板化

`task.description` 会原样进入 start / resume 提示词。可在文档和输入提示中给出结构化模板（目标、凭据、约束、已知发现、成功标准），并明确它只作为背景约束，不覆盖系统规则。

- schema 与长度限制：[`packages/shared/src/config.ts:47`](../packages/shared/src/config.ts#L47)
- 注入位置：[`packages/agent/src/prompts.ts:197`](../packages/agent/src/prompts.ts#L197)
- 文档中的任务配置表：[`docs/architecture.md:156`](architecture.md#L156)
- README 的任务 YAML 示例：[`README.md:103`](../README.md#L103)

## 不应只靠提示词的部分

以下位置适合做硬约束：

- 用量统计与并发：[`packages/agent/src/usage.ts`](../packages/agent/src/usage.ts)
- 准入控制：[`packages/server/src/admission.ts`](../packages/server/src/admission.ts)
- 图事件 schema 与 projection：[`packages/core/src/event-log.ts`](../packages/core/src/event-log.ts)、[`packages/core/src/projection.ts`](../packages/core/src/projection.ts)
- CVSS / 严重度计算：[`packages/reports/src/vulnerability.ts:84`](../packages/reports/src/vulnerability.ts#L84)
- 沙箱隔离与工具目录：[`packages/sandbox/src/`](../packages/sandbox/src/)
- 上下文预算与裁剪：[`packages/agent/src/checkpoints.ts:39`](../packages/agent/src/checkpoints.ts#L39)、[`packages/agent/src/note-discussion.ts:123`](../packages/agent/src/note-discussion.ts#L123)

## 验证方法

用固定评测任务做 A/B，模型与温度保持一致，比较以下指标：

- 首次有效发现所需轮数 / 工具调用数；
- 无效或重复动作比例；
- 工具报错率；
- 遗留 `running` 节点数与孤立节点数；
- 误报报告数与重复报告数；
- 总结和报告的字段完整度。

回归入口：

- 系统提示词测试：[`packages/agent/src/prompts.test.ts:19`](../packages/agent/src/prompts.test.ts#L19)
- 起始提示词测试：[`packages/agent/src/prompts.test.ts:135`](../packages/agent/src/prompts.test.ts#L135)
- 检查点测试：[`packages/agent/src/checkpoints.test.ts`](../packages/agent/src/checkpoints.test.ts)
- 技能加载测试：[`packages/agent/src/skills.test.ts`](../packages/agent/src/skills.test.ts)
- 多 Agent / 通信测试：[`packages/agent/src/multi-agent.test.ts`](../packages/agent/src/multi-agent.test.ts)、[`packages/agent/src/communication.test.ts`](../packages/agent/src/communication.test.ts)
- 注释讨论测试：[`packages/agent/src/note-discussion.test.ts`](../packages/agent/src/note-discussion.test.ts)
- 报告工具测试：[`packages/agent/src/report-tools.test.ts`](../packages/agent/src/report-tools.test.ts)

## 建议实施顺序

1. P0-1 任务 playbook 路由与停止条件。
2. P0-2 证据与漏洞判定 rubric。
3. P0-3 四个技能包的 SOP 与 catalog 触发条件。
4. P1-4 图记录 few-shot、P1-5 报告 rubric、P1-6 多 Agent 任务书契约。
5. P1-7 工具选择与错误恢复、P2 其余项。
