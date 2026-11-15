# AttackGraph 设计稿 v0.9（核心 + 最小服务）

**面向 AI Agent 的攻击推理图**

| 项       | 内容                                                                     |
| -------- | ------------------------------------------------------------------------ |
| 文档版本 | v0.9（实现对齐稿，基于 v0.8）                                            |
| 日期     | 2026-11-13                                                               |
| 状态     | 已实现，与代码同步                                                       |
| 前身     | v0.1/v0.2 归档于 `DESIGN-v0.2.md`；v0.3 无服务核心版；v0.4–v0.8 为上一版 |

## v0.9 修订摘要

v0.9 重新定义**画布粒度**：一个 chain = 一个任务画布，删除泳道（lane）机制。

| 项         | v0.8                               | v0.9（本版）                                                                 |
| ---------- | ---------------------------------- | ---------------------------------------------------------------------------- |
| 画布       | 一个 chain 混合多个 agent 的阶段   | **一任务一画布**：Claude 的一个任务、Strix 的一个子 agent 各用一个 chain     |
| 泳道       | 节点打包成 lane，作为阶段容器/标注 | **删除** `lanes`、`lane.add/rename/pack`、`graph_lanes`、`graph_pack`        |
| 跨任务信息 | 同一 chain 内共享节点              | **communication 节点 + `refs`**（`chain` 或 `chain/node`），不画跨 canvas 边 |
| 任务收尾   | `graph_stage` 创建总结并打包       | **`graph_summary`**：创建 `REPORT` 总结节点并连接任务前沿，无 lane           |
| 事件操作   | 10 种                              | **7 种**                                                                     |
| MCP 工具   | 13 个                              | **11 个**                                                                    |
| 查看器     | 单 chain 只读页                    | **多画布并排、切换、通信引用跳转、Markdown 快照**                            |

修订动因：多 agent 并行写入同一画布会让独立分支相互交织；泳道既不约束布局，又让阶段打包与“未归类节点”产生跨 agent 污染。任务级画布 + 通信引用更符合 Claude 的多任务与 Strix 的一 agent 一任务拓扑。

## v0.8 修订摘要（历史）

v0.8 补齐**阶段闭环与工作上下文**：Agent 不再需要靠记忆判断“哪些节点还没打包、哪些任务还没收尾”。

| 项         | v0.7                                        | v0.8（本版）                                                                          |
| ---------- | ------------------------------------------- | ------------------------------------------------------------------------------------- |
| 上下文读取 | 只有完整 snapshot                           | 新增 **`graph_status`**：未归类节点、running 节点、无连线节点、泳道成员、机械 hints   |
| 阶段确认   | `graph_pack` 只打包，总结节点需手工分步创建 | 新增 **`graph_stage`**：一次原子完成“REPORT 总结节点 + 前沿汇聚边 + 打包泳道”         |
| 写入响应   | `warnings` 字段未使用                       | 每次写入返回**结构性 hints**（未归类 ≥3、running、无连线、无泳道）                    |
| MCP 工具   | 11 个                                       | **13 个**                                                                             |
| 事件操作   | 10 种                                       | **10 种**（`graph_stage` 复用 `node.add` / `edge.add` / `lane.pack`，不新增事件类型） |
| Skill      | 只说“阶段确认后打包”                        | 可执行的阶段触发条件、粒度、总结写法与结束自检                                        |

修订动因：实际使用中 Agent 很少主动创建阶段总结节点，也很少在过程中打包；MCP 缺少“当前未归类/未收尾节点”的紧凑视图，服务端也没有任何结构性提醒。

## v0.7 修订摘要（历史）

v0.7 修正**布局语义**：图的几何由节点间的连线决定，泳道不再是承载节点的容器。

| 项         | v0.6                     | v0.7（本版）                                           |
| ---------- | ------------------------ | ------------------------------------------------------ |
| 布局依据   | 泳道容器内网格排列       | **拓扑分层**：按边的最长路径分列，列内重心排序减少交叉 |
| 节点位置   | 由泳道归属与打包顺序决定 | **由逻辑/时序关系决定**，与泳道归属无关                |
| 泳道       | 阶段容器，节点被框在其中 | **阶段标注**：节点底部 chip + 顶部图例，不约束位置     |
| 未归类节点 | 渲染在“待归类”容器       | 正常参与分层布局，chip 显示“未归类”                    |
| 跨列长边   | 经容器间隙走廊           | 经中间列的空闲竖直带绕行，不压节点                     |
| 环 / 回边  | 无显式处理               | 确定性断环；回边从图下方走廊绕行                       |

修订动因：容器网格使节点只能按泳道成行排列，位置与边无关；同一阶段的节点被塞进固定列，节点密集时逻辑/时序关系被行序淹没。

## v0.6 修订摘要（历史）

v0.6 修正数据流顺序：**节点先于泳道产生，泳道在阶段性成果出现后通过“打包”确认**。

| 项         | v0.5                       | v0.6（本版）                                                      |
| ---------- | -------------------------- | ----------------------------------------------------------------- |
| 数据流     | 先建泳道，再往泳道放节点   | **先创建节点（可不归类），阶段性成果确认后再打包成泳道**          |
| 未归类节点 | 不允许                     | `lane: null`，渲染在“待归类”容器                                  |
| 阶段确认   | `lane.add` / `lane.rename` | 新增 **`lane.pack`** 与 **`graph_pack`**：创建/复用泳道并打包节点 |
| 布局       | 固定 2/3 列                | 按容器内节点数自适应 1–4 列；节点增减自动重排                     |
| 事件操作   | 9 种                       | **10 种**（增加 `lane.pack`）                                     |
| MCP 工具   | 10 个                      | **11 个**（增加 `graph_pack`）                                    |

## v0.5 修订摘要（历史）

v0.5 不改变服务的三项职责（单写者排序、多 agent 共享、实时通知），修正 v0.4 在实际使用中暴露的问题。

| 项           | v0.4                        | v0.5（本版）                                                              |
| ------------ | --------------------------- | ------------------------------------------------------------------------- |
| 泳道         | 创建后固定                  | **动态演进**：`lane.add` / `lane.rename`，新增 `graph_lanes`              |
| 事件操作     | 7 种                        | **9 种**（增加两种泳道操作）                                              |
| MCP 工具     | 9 个                        | **10 个**（增加 `graph_lanes`）                                           |
| 节点生命周期 | 未约束                      | **running 必须在完成/失败后用 `graph_update` 收尾**                       |
| 图内容语言   | 未约定                      | **跟随用户语言**，由配套 Skill 约束                                       |
| 连线标签     | 固定中点、易重叠            | **走廊错位 + 标签避碰/背景/截断**                                         |
| 图的布局     | 泳道 = 竖列                 | **泳道 = 阶段容器（簇）**，节点在容器内自由换行                           |
| 节点视觉     | 状态/类型差异微弱、形状各异 | **统一圆角矩形 + 状态头 + 类型图标 + 状态徽章**，图例/容器/页脚统一 token |
| 节点类型     | 个人定义的 9 类             | **锚定 STIX 2.1 / ATT&CK / 攻击图理论**的 10 类，历史名称自动映射         |
| 配套 Skill   | 无                          | `.claude/skills/attackgraph/SKILL.md`                                     |

修订动因：实际使用中（1）Agent 在开题时预声明空泳道，无法随推理结果演进；（2）`running` 节点无人收尾；（3）中英混杂输出；（4）同一泳道间隙内的多条边标签互相压字。

## v0.4 修订摘要（历史）

| 项                                   | v0.2           | v0.3      | v0.4                                               |
| ------------------------------------ | -------------- | --------- | -------------------------------------------------- |
| 观测适配器 / Hook / spool            | 有             | 删除      | **仍删除**                                         |
| 显著性规则                           | 内建 + 扩展点  | 人工 YAML | **人工 YAML（不变）**                              |
| 自动合并 / 候选 / 预算 / consolidate | 有             | 删除      | **仍删除**                                         |
| 单写者服务（daemon）                 | 有             | 删除      | **恢复：必需**                                     |
| MCP 传输                             | stdio + HTTP   | 仅 stdio  | **stdio 桥接 + HTTP MCP**                          |
| 实时推送（SSE）                      | 有             | 删除      | **恢复：最小实现**                                 |
| 查看器                               | 复杂面板       | 删除      | **恢复：单页只读（可选打开）**                     |
| REST API / 远程 / 认证 / 多租户      | 有             | 删除      | **仅保留服务内部所需的最小 HTTP，不做远程/多租户** |
| 输出                                 | SVG/PNG/DOT/MD | SVG+MD    | **SVG + Markdown**                                 |

原则：**服务只做三件事 —— 单写者排序、多 agent 共享、实时通知。其余扩展一律不做。**

### 为什么必须恢复服务

v0.3 的"多进程 + 文件锁"方案有三个无法接受的问题：

1. **竞态与顺序**：seq 分配依赖读最后一行，锁粒度与错误处理容易出错；事件顺序不可靠。
2. **多 agent 共享**：Strix 的并行子 agent 需要同一状态与一致排序，文件锁只是权宜之计。
3. **实时性**：没有常驻进程，就没有稳定的推送通道；只能轮询文件。

因此恢复**最小服务**，但明确它只承担这三项职责，不承担采集、语义处理、远程访问等职责。

---

## 1. 问题与核心用例

**核心用例**：AI Agent 在攻击/解题过程中，把"做了什么、结果如何、为什么"持续写进一张结构化攻击图；人类预先配置"什么算关键成果"；随时导出确定性的 SVG 或 Markdown。

**核心价值**：

1. 攻击推理可读、可查、可回放；
2. 重大成果（flag、凭证、权限、结论）被规则自动突出；
3. Agent 与人类都不需要手工排版。

**不解决**：多人协同编辑、远程公网访问、审计全量工具调用、自动发现攻击路径、自动合并语义节点。

---

## 2. 范围

### 2.1 核心功能（本设计只做这些）

1. **事件日志 + 投影**：`events.jsonl` 是唯一真相，状态可回放。
2. **一任务一画布**：每个任务使用一个独立 chain；节点直接属于该画布，不再有未归类/泳道归属状态。跨任务信息通过 `communication` 节点的 `refs` 引用另一个 chain（或 chain/node）。
3. **常驻服务**：单写者、单调 revision、SSE 通知、最小 HTTP 面。
4. **MCP 接口**：stdio 桥接（Claude）与 HTTP MCP（Strix/多 agent）。
5. **正交编码**：颜色 = 过程状态；状态头中的图标/标签 = 节点类型；所有节点统一形状。
6. **人工显著性规则**：YAML 配置，命中后自动创建 milestone 节点。
7. **确定性渲染**：同一事件日志 → 同一 SVG（逐字节）。
8. **多 chain / 多 agent**：单服务承载多个 chain，写入串行化。
9. **任务级画布**：Claude 的一个用户任务一个 chain；Strix 的一个子 agent 任务一个 chain。`graph_chains` 列出全部任务画布，查看器可并排打开。
10. **导出**：SVG、Markdown 快照。
11. **任务收尾**：`graph_summary` 一次原子完成“REPORT 总结节点 + 任务前沿汇聚边”，不涉及任何容器或泳道。
12. **工作上下文**：`graph_status` 与每次写入返回的结构性 hints，主动暴露未收尾、无连线节点与缺失总结；hints 只做机械统计，不做语义判断。

### 2.2 明确不做（从设计中删除，不实现）

| 类别     | 删除项                                                            |
| -------- | ----------------------------------------------------------------- |
| 采集     | Hook、PostToolUse、spool、run-artifact 适配器、自动工具调用捕获   |
| 服务扩展 | 远程部署、认证体系、多租户、REST 管理面、复杂仪表盘、任务队列     |
| 语义处理 | 相似度去重、自动合并、自动归档、候选状态、consolidate、预算系统   |
| 输出     | PNG、DOT、CI 集成、Slack/邮件推送                                 |
| 采集层   | observation 自动入库（`graph_observe` 仅在 Agent 主动调用时写入） |

> 服务只保留：单写者、SSE 通知、单页只读视图、内部 HTTP（供 MCP 桥接与查看器使用）。

> 如果未来需要上述能力，应作为独立项目/插件重新立项，而不是在本核心中预留抽象。

---

## 3. 设计原则

1. **事件是唯一真相**：派生数据可删、可重建。
2. **写入接口只有 MCP**：HTTP 只用于服务内部桥接与只读查看，不作为第二套写入面。
3. **单写者服务**：daemon 独占写路径，保证 seq 与顺序；客户端不直接写日志。
4. **写路径极简**：追加事件、返回 revision；渲染按需/按 revision 缓存，不在热路径。
5. **正交编码**：颜色（状态）与类型图标/标签互不复用；节点形状不承载语义。
6. **语义判断交给 Agent**：服务端只做形式校验与人工规则的机械匹配。
7. **人工规则优先于自动推断**：什么算关键成果由人配置，不由算法猜。
8. **确定性**：同输入同输出，不依赖字体度量、时间、随机数。
9. **一任务一画布**：一个 chain 只承载一个任务的推理；任务之间不共享画布，跨任务信息用 `communication` 节点的 `refs` 引用。
10. **节点有生命周期**：`running` 是临时状态，任务结束必须由 Agent 更新为 `success` / `fail` / `abandoned`。
11. **单画布无跨边**：边只连接同一 chain 内的节点；跨任务关系不画线，避免不同任务的分支在几何上纠缠。

---

## 4. 领域模型

### 4.1 实体

```text
Chain 1 ── * Node        （chain = 一个任务画布）
Chain 1 ── * Edge
Chain 1 ── * Event (append-only)
Edge  * ── 1 Node (from) / 1 Node (to)
Node  * ── 0..* Ref      （仅 communication 节点，指向其他 chain / chain.node）
```

### 4.2 Chain

| 字段       | 类型   | 说明                                                                       |
| ---------- | ------ | -------------------------------------------------------------------------- |
| `chain`    | string | 唯一名，`[A-Za-z0-9][A-Za-z0-9_.-]{0,63}`；**一个 chain 就是一个任务画布** |
| `title`    | string | 任务/画布展示标题                                                          |
| `agent`    | string | 默认 agent 标识                                                            |
| `revision` | int    | 当前最大 seq                                                               |

画布规则：

- 一个任务一个 chain：Claude 的一个用户任务一个 chain；Strix 的一个子 agent 任务一个 chain；
- 同一 chain 内只写这个任务的节点与边，不混入其他任务；任务之间通过 `communication` 节点的 `refs` 引用；
- 任务结束时用 `graph_summary` 生成该画布的 `REPORT` 总结节点；
- 不再提供泳道、打包或“未归类”状态。

### 4.3 Node

| 字段           | 类型     | 说明                                                                      |
| -------------- | -------- | ------------------------------------------------------------------------- |
| `id`           | string   | chain 内唯一；缺省自动 `N1..`                                             |
| `type`         | enum     | 节点类型（§5.2）                                                          |
| `status`       | enum     | 过程状态（§5.1）；`running` 必须在任务结束后更新                          |
| `title`        | string   | 标题                                                                      |
| `lines`        | string[] | 明细                                                                      |
| `refs`         | string[] | 仅 `communication`：跨任务引用，元素为 `chain` 或 `chain/node`；最多 8 条 |
| `significance` | object?  | 仅 milestone：`{kind, value, rule_id}`                                    |
| `archived`     | bool     | 逻辑归档，渲染时跳过                                                      |

### 4.4 Edge

| 字段          | 类型            | 说明                  |
| ------------- | --------------- | --------------------- |
| `from` / `to` | string          | 必须指向存在节点      |
| `kind`        | enum            | 颜色语义（同 status） |
| `label`       | string          | 短标签                |
| `style`       | `""` / `dashed` | 虚线                  |

---

## 5. 编码系统

### 5.1 颜色 = 过程状态

| 颜色                          | status      | 含义              |
| ----------------------------- | ----------- | ----------------- |
| 绿 #39ff14                    | `success`   | 成功              |
| 红 #ff4040                    | `fail`      | 失败 / 被拒       |
| 黄 #ffd60a                    | `partial`   | 部分成果          |
| 蓝 #4da3ff                    | `running`   | 正在进行          |
| 灰 #9aa0b0                    | `ready`     | 准备开始 / 待验证 |
| 黑（填充 #000，边框 #555566） | `abandoned` | 已放弃            |

### 5.2 节点类型 = 状态头中的图标与标签

**所有节点使用同一个圆角矩形**。类型不再通过形状表达，而是通过节点状态头中的**类型图标 + 大写类型标签**表达。颜色仍只表示过程状态。

节点类型表（前 7 类锚定公开分类体系，后 3 类为本图的控制/协调扩展）：

| type            | 含义                         | 权威锚点                                           | 性质 |
| --------------- | ---------------------------- | -------------------------------------------------- | ---- |
| `observation`   | 观测事实、证据、回显         | STIX 2.1 `observed-data`                           | 核心 |
| `indicator`     | 线索、可验证指标、待验证假设 | STIX 2.1 `indicator`                               | 核心 |
| `asset`         | 主机、服务、身份、基础设施   | STIX 2.1 `infrastructure` / `identity`             | 核心 |
| `action`        | 攻击动作、使用的技术         | MITRE ATT&CK Technique / STIX `attack-pattern`     | 核心 |
| `exploit`       | 对漏洞的利用动作/结果        | 攻击图 exploit 节点（Louthan/Gonda）；ATT&CK + CVE | 核心 |
| `vulnerability` | 漏洞、弱点、根因             | STIX 2.1 `vulnerability`；CVE / CWE                | 核心 |
| `goal`          | 攻击目标/子目标              | Goal-oriented attack graph（目标导向攻击图）       | 核心 |
| `milestone`     | 阶段成果（由人工规则生成）   | 本图扩展：significance                             | 扩展 |
| `report`        | 汇总报告                     | STIX 2.1 `report`                                  | 核心 |
| `communication` | Agent 间通信                 | 本图扩展：多 agent 协调                            | 扩展 |

兼容：v0.4/v0.5 历史日志中的 `info` → `observation`、`lead` → `indicator`、`rootcause` → `vulnerability`、`comm` → `communication`、`decision` → `observation`，回放时自动映射，不改写历史日志。

节点类型标签（`OBSERVATION`、`EXPLOIT`、`MILESTONE`…）印在状态头左侧；右侧是状态徽章（`SUCCESS`、`RUNNING`…）。

---

## 6. 事件模型

### 6.1 事件封套

```json
{
  "v": 1,
  "seq": 42,
  "ts": "2026-11-13T02:00:00Z",
  "chain": "levitation",
  "agent": "claude-code/team-1903",
  "op": "node.add",
  "client_event_id": "uuid-or-null",
  "data": {}
}
```

- `seq` 在 chain 内单调递增，由 daemon 在单写者锁内分配；
- `client_event_id` 幂等键，重复提交不重复生效；
- `ts` 仅参考，排序以 `seq` 为准。

### 6.2 操作（7 种）

| op              | data                                            | 语义                               |
| --------------- | ----------------------------------------------- | ---------------------------------- |
| `chain.create`  | title?, agent?                                  | 创建任务画布；已存在时只更新元数据 |
| `node.add`      | id?, type, status, title, lines?, refs?, after? | 添加节点；`refs` 仅 communication  |
| `node.update`   | id, status?, type?, title?, lines?, refs?       | 更新节点                           |
| `node.archive`  | id, reason?                                     | 逻辑归档（渲染跳过，历史保留）     |
| `edge.add`      | from, to, kind, label?, style?                  | 添加同一画布内的边（重复边幂等）   |
| `milestone.add` | title, significance{kind,value}, evidence?      | 显式成果                           |
| `observe`       | kind, summary                                   | Agent 主动记录的低级事实（不渲染） |

`graph_summary` 不新增事件类型：它是一个原子批次，依次执行 `node.add`（REPORT 总结节点）与若干 `edge.add`（任务前沿 → 总结）。

自动生成的事件（规则命中）写入日志，与父事件同批提交，保证回放一致。

### 6.3 原子性

- 一次 `graph_add` / `graph_update` 是一个原子批次；
- 任一事件非法 → 整批拒绝，不落盘；
- 规则生成的 milestone 事件与父事件同批写入。

### 6.4 幂等

- `client_event_id` 在 chain 内唯一；
- 重复提交返回 `duplicates: n`，不重复应用。

---

## 7. 状态投影与存储

### 7.1 投影

按 `seq` 顺序重放事件，得到：

```text
{chain, title, agent, nodes[], edges[], revision}
```

不变量：

- node.id 唯一；
- 节点直接属于 chain；没有 lane / 未归类状态；
- `refs` 只出现在 `communication` 节点，每项为 `chain` 或 `chain/node`，最多 8 条；
- edge 端点必须存在，且只能是同一 chain 内的节点；
- significance 仅出现在 milestone；
- archived 节点不参与渲染，但参与投影；
- 旧日志中的 `lane.*` 事件在回放时跳过并记录 warning；旧 `node.add` 的 `lane` 字段被忽略。

### 7.2 目录结构

```text
<data_root>/
  <chain>/
    significance.yaml      # 人工配置（核心）
    events.jsonl           # 唯一真相
    render/
      rev-000042.svg       # 导出产物（可删）
```

- **daemon 持有内存投影**；启动时从日志重建；
- 无 snapshot 缓存、无索引文件；渲染缓存按 revision 失效；
- 日志是唯一持久化真相。

### 7.3 并发与单写者

- **只有 daemon 写日志**；MCP 桥接与 HTTP 客户端都通过 daemon 提交；
- 每 chain 一把写锁，daemon 内分配 `seq` 后再落盘；
- 同一批次原子应用：先投影校验，再追加，再切换内存状态；
- 多 agent 并发请求由 daemon 串行化，顺序由到达顺序决定；
- 崩溃恢复：重启时重放日志；已 ack 的事件已 flush，不丢。

### 7.4 回放与损坏

- 启动读取时逐行解析；损坏行跳过并记录 warning；
- 不允许修改历史行；
- 归档节点保留在日志中。

---

## 8. 接口：MCP + 最小服务面

### 8.1 工具

| 工具              | 入参                                                 | 返回                                                                |
| ----------------- | ---------------------------------------------------- | ------------------------------------------------------------------- |
| `graph_open`      | chain, title?, agent?                                | revision, rules_loaded                                              |
| `graph_summary`   | chain, title, lines?, status?, node_ids?             | revision, summary_id                                                |
| `graph_add`       | chain, nodes[]?, edges[]?（communication 可带 refs） | revision, ids, milestones, warnings                                 |
| `graph_update`    | chain, id, status?, type?, title?, lines?, refs?     | revision, changed, warnings                                         |
| `graph_archive`   | chain, id, reason?                                   | revision                                                            |
| `graph_milestone` | chain, title, kind, value, evidence?                 | revision, id                                                        |
| `graph_observe`   | chain, kind, summary                                 | revision, detections                                                |
| `graph_status`    | chain                                                | revision, counts, summaries, running, isolated, refs, recent, hints |
| `graph_snapshot`  | chain, max_tokens?                                   | Markdown / JSON                                                     |
| `graph_export`    | chain, format=svg\|markdown                          | 文件路径 + revision                                                 |
| `graph_chains`    | —                                                    | 任务画布列表（含节点/边/总结数）                                    |

约束：

- 返回体保持紧凑，**不内联 SVG**；`graph_export` 返回文件路径；
- `graph_snapshot` 受 `max_tokens` 限制；
- 所有写工具支持 `client_event_id`；
- 所有写工具可选 `agent`，用于多 agent 归因（工具参数 > `X-AGG-Agent` > 桥接环境变量）；
- **一任务一画布**：`graph_open` 的 `chain` 就是任务标识；不同任务使用不同 chain；
- **任务收尾用 `graph_summary`**：在一个原子批次里创建 `report` 总结节点，把任务内“无任务内后继边”的前沿节点连到总结；`node_ids` 省略时覆盖全部可见节点；
- **跨任务信息用 `communication` + `refs`**：`refs` 元素为 `chain` 或 `chain/node`，其他类型带 `refs` 会被拒绝；
- **`graph_status` 是决策前的上下文视图**：running、无连线、已有总结、跨任务引用、最近节点和 hints；写入响应中的 `warnings` 也返回同一套 hints；
- **hints 只做机械统计**（running 未收尾、无连线节点 ≥2、节点 ≥4 但无 REPORT 总结），不做语义推断；
- `graph_update` 必须用于收尾 `running` 节点；
- MCP 是**唯一写入语义**；HTTP 只做桥接与只读。

### 8.2 传输

| 宿主              | 方式                                                  |
| ----------------- | ----------------------------------------------------- |
| Claude Code       | `agmcp`（stdio 桥接）→ daemon                         |
| Strix（多 agent） | MCP HTTP `/mcp`（Bearer 可选）→ daemon；或 stdio 桥接 |

- 所有路径最终汇入同一个 daemon，**只有 daemon 写日志**；
- 不再依赖文件锁，也不存在多进程直接写日志。

### 8.3 最小 HTTP 面（服务内部/只读）

| Method | Path                                                | 用途                                         |
| ------ | --------------------------------------------------- | -------------------------------------------- |
| POST   | `/v1/chains/{chain}/open`                           | MCP 桥接打开/创建 chain（内部）              |
| POST   | `/v1/chains/{chain}/events`                         | MCP 桥接提交批次（内部）                     |
| POST   | `/v1/chains/{chain}/summary`                        | MCP 桥接执行任务收尾（内部）                 |
| POST   | `/v1/chains/{chain}/export`                         | MCP 桥接导出文件（内部）                     |
| GET    | `/v1/chains`                                        | 任务画布列表（含节点/边/总结数）             |
| GET    | `/v1/chains/{chain}/status`                         | 工作上下文（running/无连线/总结/refs/hints） |
| GET    | `/v1/chains/{chain}/snapshot?format=json\|markdown` | 只读快照                                     |
| GET    | `/v1/chains/{chain}/svg?rev=N`                      | 只读 SVG                                     |
| GET    | `/v1/chains/{chain}/stream`                         | SSE 变更通知                                 |
| GET    | `/`                                                 | 单页只读查看器                               |
| GET    | `/healthz`                                          | 存活（Bearer 模式下免鉴权）                  |

约束：

- 默认仅监听 `127.0.0.1` 或 Unix socket；
- Strix 容器需要访问时，绑定到专用 Docker 网络并提供 Bearer token；
- **不做**远程公网部署、多租户、REST 管理面。

### 8.4 SSE 契约（最小）

```
event: revision
id: 42
data: {"chain":"levitation","revision":42}

: heartbeat   （每 15s）
```

- SSE 只是"有变化"的通知；客户端按 revision 拉取 snapshot/SVG；
- 慢客户端队列满即丢弃，客户端重连后全量拉取；
- 不做事件回放流、不做增量补发。

### 8.5 查看器（单页只读，多画布）

- 由 daemon 提供静态单页；
- 左侧列出全部任务画布（title / chain / agent / 节点数 / revision）；
- **多视图**：可同时打开多个画布并排显示，每个画布独立订阅 SSE、按 revision 刷新 `<img>`；
- 画布切换：点击侧栏打开/关闭；打开状态保存在浏览器本地（localStorage）；
- **通信引用跳转**：读取 snapshot JSON 中的 `communication.refs`，每个引用显示为 `↗ chain/node` chip，点击在另一窗格打开被引用画布；
- 每个画布可展开 Markdown 快照；
- 不做分析型仪表盘；浏览器**不是必需**：没有浏览器时，MCP/CLI 导出仍然完整可用。

### 8.6 Agent 使用约定（配套 Skill）

服务端不做语义推断，以下约定由 Agent 侧执行；仓库提供 `.claude/skills/attackgraph/SKILL.md`，Claude Code 会自动发现。其他宿主可复制到 `~/.claude/skills/attackgraph/`。

| 约定         | 内容                                                                                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 语言         | 节点标题、`lines`、总结与边标签**跟随用户当前语言**；命令、路径、flag、payload 保持原文，不翻译                                                       |
| 一任务一画布 | 每个任务一个 chain：Claude 按用户任务切换 chain；Strix 每个子 agent 使用自己的任务 chain；不把多个并行任务写进同一画布                                |
| 任务内记录   | `graph_add` 记录每个动作（含失败），并带因果/时序边；未完成的节点用 `running`，完成后立即 `graph_update`                                              |
| 跨任务信息   | 使用其他 agent/任务的重要信息时，在本画布创建 `communication` 节点，`refs=["<other-chain>" 或 "<other-chain>/<node>"]`，标题/明细写“用了什么、为什么” |
| 任务收尾     | 任务结果明确后调用 `graph_summary(title, lines)`；不要等整个 engagement 结束                                                                          |
| 上下文检查   | 每 2–4 个动作调用 `graph_status`：处理 running、补边、确认已有总结与 refs；写入响应 `warnings` 同样要处理                                             |
| 结束自检     | 无 running；无孤立链段；有 `REPORT` 总结；跨任务信息均有 communication + refs                                                                         |
| 记录粒度     | 每个改变攻击状态的动作都记录；长工具输出用 `graph_observe` 摘要，不塞进节点 `lines`                                                                   |
| 边标签       | 建议 ≤12 字符，渲染器超过 16 字符会截断；只连因果/时序相关的节点                                                                                      |
| 重试         | 重试写操作必须复用相同的 `client_event_id`                                                                                                            |

> 语言由 Agent 依据用户语言决定，服务端不做自动翻译；图例等静态 UI 文字不随图内容变化。

> Skill 是**决策规则，不是剧本**：其中的任务名、节点数量、调用顺序仅为示例，Agent 必须根据当前任务实际发生的动作与证据决定图中的内容与结构，禁止照搬。

> 画布粒度由任务决定，不按 kill chain 模板拆分；一个任务只有一条线就只画一条线；不得为了填满画布而虚构节点。

---

## 9. 显著性规则（人工配置）

这是本设计的**唯一策略层**：人类用它告诉系统"这个任务里什么算关键成果"。

### 9.1 文件与生命周期

- 位置：`<data_root>/<chain>/significance.yaml`；
- 由人编写，Agent 不可通过 MCP 修改；
- daemon 在 chain 首次打开时读取并校验；校验失败则拒绝打开 chain；
- 修改后需重启 daemon 生效（无热加载，避免复杂度）。

### 9.2 规范语法（v1）

```yaml
version: 1
rules:
  - id: flag
    description: "CTF flag"
    match: 'POCTF\{[^}\s]{4,}\}'
    flags: ""
    kind: flag
    title: "FLAG: {match}"
    status: success
    dedupe: match
    stop: true
    max_matches: 1

  - id: root-shell
    description: "获得 root shell"
    match: 'uid=0\(root\)|root shell'
    kind: root
    title: "root shell"
    status: success
    dedupe: match
    stop: true
```

### 9.3 字段定义

| 字段          | 必填 | 类型              | 约束 / 语义                                       |
| ------------- | ---- | ----------------- | ------------------------------------------------- |
| `id`          | 是   | string            | `[a-z0-9_-]{1,40}`，chain 内唯一                  |
| `description` | 否   | string            | 仅供人阅读                                        |
| `match`       | 是   | string            | 正则表达式，长度 ≤ 512                            |
| `flags`       | 否   | string            | 仅允许 `i`、`m`、`s` 的组合                       |
| `kind`        | 是   | string            | `[a-z0-9_-]{1,40}`，写入 significance             |
| `title`       | 否   | string            | 模板，默认 `"{kind}: {match}"`，长度 ≤ 200        |
| `status`      | 否   | enum              | `success` \| `partial` \| `ready`，默认 `success` |
| `dedupe`      | 否   | `match` \| `none` | 默认 `match`：同 kind+同匹配值只建一次            |
| `stop`        | 否   | bool              | 默认 `true`：该文本命中本规则后不再评估后续规则   |
| `max_matches` | 否   | int               | 1–10，默认 1；单条文本最多创建的 milestone 数     |

画布与规则：

- milestone 直接写入当前任务画布，不再解析泳道；
- 旧配置中的 `lane` 字段与 `{lane}` 占位符被接受但忽略（`{lane}` 渲染为 `-`），避免破坏已有文件；
- 修改规则文件后仍需重启 daemon（§9.1）。

### 9.4 模板占位符（仅这些）

| 占位符          | 值                                      |
| --------------- | --------------------------------------- |
| `{match}`       | 完整匹配文本                            |
| `{g1}` … `{g9}` | 第 N 个捕获组                           |
| `{g:name}`      | 命名捕获组                              |
| `{kind}`        | 规则的 kind                             |
| `{rule}`        | 规则 id                                 |
| `{lane}`        | 旧占位符，固定渲染为 `-`（兼容）        |
| `{node}`        | 触发节点 id；observe 时为 `observation` |

未知占位符 → 配置错误。**不支持表达式、函数、环境变量。**

### 9.5 求值流程

```text
文本 = node.title + "\n" + node.lines.join("\n")   （或 observe.summary）
for rule in rules（按文件顺序）:
    if rule 未启用: continue
    for match in finditer(rule.match, 文本)[:rule.max_matches]:
        key = rule.kind + ":" + match
        if rule.dedupe == "match" and key 已存在: continue
        title = 渲染(rule.title, match, rule, node)
        emit milestone.add {
            title, status: rule.status,
            significance: {kind: rule.kind, value: match.group(0), rule_id: rule.id}
        }
        if 触发节点存在: emit edge.add(触发节点 → milestone, kind=success)
    if rule.stop and 本规则有匹配: break
```

- 规则生成的事件与父事件同一原子批次；
- 事件日志记录规则 id 与匹配值，回放结果一致；
- milestone 节点 id：`kind == "flag"` 时为 `FLAG`、`FLAG2`…；否则 `MS1`、`MS2`…。

### 9.6 触发点

| 工具              | 扫描文本                   |
| ----------------- | -------------------------- |
| `graph_add`       | 每个节点的 `title + lines` |
| `graph_update`    | 更新后的 `title + lines`   |
| `graph_observe`   | `summary`                  |
| `graph_milestone` | 不扫描（显式创建）         |

### 9.7 校验规则

加载时校验，任何一项失败 → `graph_open` 返回错误，chain 不可用：

- YAML 可解析；`version == 1`；`rules` 为数组；
- 规则数 ≤ 50；文件 ≤ 64 KB；
- id 唯一且符合字符集；
- `match` 可编译；flags 合法；长度 ≤ 512；
- `title` 模板占位符合法；
- `status` 合法；`max_matches` 1–10。

### 9.8 安全约束

- 输入文本截断到 4 KB 再匹配；
- 规则数、正则长度、max_matches 设上限，降低灾难性回溯风险；
- 文档建议使用简单、无嵌套量词的模式；
- 规则文件与数据目录权限 0700；
- Agent 无权限写 `significance.yaml`。

### 9.9 人工配置流程

```bash
# 1. 创建/编辑规则
$EDITOR ~/.local/share/attackgraph/<chain>/significance.yaml

# 2. 本地校验（不启动服务）
agctl rules check --root ~/.local/share/attackgraph --chain <chain>

# 3. 重启 daemon 生效
```

`agctl` 只是本地校验/导出工具；MCP 是唯一写入面。

---

## 10. 渲染

### 10.1 布局（拓扑分层）

布局是**图的纯函数**：节点位置只由节点、边和文本决定；每个 chain 只画自己的任务。

- **分层依据是边**：每条边表示一次因果/时序推进；节点列号 = 从源点出发的最长路径长度，因此所有前向边都指向右方；
- **同列排序**：先按节点插入顺序，再做 4 轮确定性重心（barycenter）扫描，把节点拉近其相邻节点，减少连线交叉；
- **无连线节点**：仍参与布局，落在第 0 列；它们的位置由插入顺序决定，不伪造关系；
- **环与回边**：遇到环时按节点顺序确定性断环；剩余回边不参与分层，从图下方专用走廊绕行，并抬高画布高度；
- **跨任务引用**：`communication` 节点底部显示中性 `↗ chain/node` chip，不绘制跨画布边；查看器用该引用打开另一个画布；
- **跨度 > 1 列的长边**：经中间各列的空闲竖直带绕行（逐列求无节点区间并取交集），不压节点；相邻列用 S 曲线；
- **连线被节点遮挡**：所有边先于节点绘制，节点始终位于边之上；
- 列宽 = 该列最宽节点；列间距 120px，行间距 40px；节点高度由换行后的行数决定；
- 布局不缓存节点坐标，节点/边/文本变化后整体重算；不读取字体度量（确定性宽度表）。

### 10.2 视觉

统一视觉语言：节点、引用 chip、图例、页脚共享同一套 **header strip + 圆角徽章 + 状态色** token。

- 颜色按 §5.1，类型按 §5.2；**所有节点统一为圆角矩形**，不用形状区分类型；
- 节点顶部为深色状态头：
  - 左侧：类型图标 + 大写类型名（`OBSERVATION`、`EXPLOIT`…），是唯一的节点类型识别通道；
  - 右侧：状态徽章（`SUCCESS`、`FAIL`、`RUNNING`…），保证色盲可用；
  - 头部下边线与图标/文字使用状态色；
- 标题使用状态色加粗；明细使用中性高对比文字；节点 id 在右下角；
- `communication` 节点用底部中性 chip 显示 `↗ chain/node` 引用；
- 顶部图例使用状态色徽章 + 类型图标；底部使用状态计数徽章 + revision；
- archived 节点不渲染；
- 边标签带背景框，按“右 / 左 / 上 / 下 / 更远偏移”的固定顺序做**碰撞检测**，避开节点与已放置标签；
- 边标签超过 16 个字符截断并加 `…`；节点文字由 Agent 决定语言，渲染器不做翻译。

### 10.3 输出

| 格式     | 用途             | 生成时机                          |
| -------- | ---------------- | --------------------------------- |
| SVG      | 主产物           | `graph_export`                    |
| Markdown | Agent/人快速阅读 | `graph_export` / `graph_snapshot` |

- 输出路径：`<chain>/render/rev-<N>.svg`；
- daemon 按 revision 缓存渲染结果，`GET /svg` 命中缓存；
- 同一 revision 的 SVG 逐字节一致；
- 不生成 PNG/DOT。

---

## 11. 部署

### 11.1 形态

一个常驻 **daemon** + 两种 MCP 接入 + 一个只读查看器：

```text
Claude ── stdio ──▶ agmcp ──┐
                            ├──▶ agd（单写者）──▶ events.jsonl
Strix ── HTTP MCP ──────────┘        │
                                     ├──▶ 内存投影 / SVG 缓存
Browser ◀──── SSE + 只读 HTTP ───────┘
```

- `agd`：唯一写入者、sequence 分配、投影、渲染缓存、SSE；
- `agmcp`：stdio 桥接，把 MCP 调用转成 daemon 的内部 HTTP；
- Strix：直接用 HTTP MCP（`/mcp`）；
- 不做远程公网部署、多租户、集群。

### 11.2 Claude Code

1. 启动 daemon（用户级 systemd/launchd 或手动）；
2. 注册 stdio MCP：

```json
{
  "mcpServers": {
    "attackgraph": {
      "command": "agmcp",
      "env": {
        "AGG_URL": "http://127.0.0.1:8787",
        "AGG_AGENT": "claude-code"
      }
    }
  }
}
```

### 11.3 Strix（多 Agent）

推荐把 daemon 作为 sidecar 容器放在 Strix 使用的 Docker 网络上：

```json
{
  "name": "attackgraph",
  "transport": "http",
  "url": "http://attackgraph:8787/mcp",
  "auth": { "kind": "bearer", "token": "<AGG_TOKEN>" },
  "allowed_tools": [
    "graph_open",
    "graph_summary",
    "graph_add",
    "graph_update",
    "graph_archive",
    "graph_milestone",
    "graph_observe",
    "graph_status",
    "graph_snapshot",
    "graph_export",
    "graph_chains"
  ]
}
```

- 所有子 agent 共享同一 daemon，但**每个子 agent 任务使用自己的 chain**；根 agent 使用单独的协调 chain；
- 子 agent 在自己画布内完整记录任务；引用其他 agent 的发现时，在本画布创建 `communication` 节点并写入 `refs`；
- `agent` 字段由各子 agent 的环境或包装脚本注入；
- 数据目录挂宿主卷；daemon 不与公网互通；
- Bearer token 仅用于 Docker 网络内的访问控制。

若 Strix 无法访问容器网络，也可使用 stdio 桥接（`command: agmcp`），但需确保桥接进程能访问 daemon 或共享数据目录。

### 11.4 并发与顺序

- daemon 内每 chain 一把写锁，`seq` 单调递增；
- 所有 agent 的写入串行化，顺序由到达顺序决定；
- 事件带 `agent`，用于区分来源；
- `graph_update` 字段级更新按事件顺序后到者生效；
- 无乐观锁、无冲突 UI（核心不需要）。

### 11.5 部署检查

- daemon 仅监听 loopback 或专用 Docker 网络；
- SSE 可达、`/healthz` 正常；
- Strix 容器能解析 daemon 主机名并完成 Bearer 鉴权；
- 数据目录可写、权限 0700；
- 重启 daemon 后投影从日志正确重建。

---

## 12. 安全与脱敏

- 默认仅监听 loopback / Unix socket；
- 非 loopback（如 Docker 网络）必须启用 Bearer token；
- 数据目录权限 0700；
- 写入前对 `observe.summary`、节点 `lines` 中的常见秘密脱敏：
  - 比赛 token（可配置正则）、`session=…`、JWT、私钥块；
- flag **默认不脱敏**（它是成果）；
- 规则文件由人维护，Agent 无写权限；
- 查看器只读；不执行事件内容；SVG 输出做 XML 转义；
- 不做公网暴露、多租户与完整认证体系。

---

## 13. 测试与验收

### 13.1 测试

| 层级       | 内容                                                                                                                                      |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 规则       | YAML 解析、字段校验、模板渲染、命中/去重/stop/max_matches；旧 `lane` 字段忽略                                                             |
| 投影       | 事件重放一致；不变量；损坏行容错；旧 lane 事件跳过；`refs` 校验；多任务画布独立                                                           |
| 并发       | 多个 MCP 客户端并发提交，daemon 串行化，seq 连续、无丢失、无重复                                                                          |
| 幂等       | 相同 client_event_id 只生效一次                                                                                                           |
| 渲染       | 黄金 SVG 哈希；同 revision 逐字节一致；拓扑分层与重心排序；communication 引用 chip；长边绕行空闲带；回边走廊；状态头/类型徽章；边标签避碰 |
| MCP        | stdio 桥接与 HTTP MCP 的 initialize / tools/list / tools/call                                                                             |
| 任务收尾   | `graph_summary` 原子创建总结节点与前沿汇聚边；`node_ids` 子集；相同 client_event_id 重试幂等                                              |
| 工作上下文 | `graph_status` 的 running/无连线/总结/refs；写入响应 hints；hints 不改变图状态                                                            |
| 查看器     | 多画布打开/关闭、SSE 刷新、引用 chip 跳转（静态检查）                                                                                     |
| SSE        | 变更后 1s 内推送；断线重连后全量拉取                                                                                                      |
| 恢复       | 重启 daemon 后投影一致、已提交事件不丢                                                                                                    |
| 端到端     | Claude 多任务多画布；Strix 每个子 agent 独立画布 + communication refs                                                                     |

### 13.2 验收标准

- [ ] daemon 单写者运行，默认仅 loopback 可达；
- [ ] Claude 通过 stdio 桥接完成"侦察 → 失败 → 成功 → flag"记录；
- [ ] Strix 通过 HTTP MCP 接入，两个子 agent 各写自己的任务 chain；跨 agent 信息用 communication + refs 表达，事件完整；
- [ ] 人工配置的 flag 规则命中后自动生成 milestone 并连边；
- [ ] 规则语法错误时 `graph_open` 拒绝并给出具体字段错误；
- [ ] `graph_export` 产出确定性 SVG；
- [ ] SSE 在 1s 内通知查看器；
- [ ] 重启 daemon 后投影与渲染一致；
- [ ] 删除 `significance.yaml` 后系统仍可工作（无自动成果检测）；
- [ ] 非 loopback 访问必须 Bearer 鉴权；
- [ ] 每个任务一个 chain；`graph_chains` 返回每个画布的 title/agent/节点数/边数/总结数；
- [ ] `communication` 节点的 `refs` 能写入、回放、渲染为 `↗ chain/node` chip，并在查看器中打开引用画布；
- [ ] 非 communication 节点带 `refs` 被拒绝；
- [ ] `graph_summary` 一次调用生成 `report` 总结节点并连接任务前沿；同一 `client_event_id` 重试不新增节点；
- [ ] `graph_status` 返回 running/无连线/已有总结/refs 与 hints；写入响应的 `warnings` 包含同类提示；
- [ ] 节点位置由边决定（前向边向右）；
- [ ] 跨多列长边经中间列空闲带绕行，回边从图下方走廊绕行；
- [ ] 多条同向边的标签互不重叠，标签不被节点覆盖；
- [ ] 查看器可同时打开多个画布、独立刷新、关闭，并记住打开状态；
- [ ] Skill 生效：中文会话产出中文节点/边标签；一任务一画布；`running` 节点在任务结束后被 `graph_update` 收尾。

---

## 14. 非核心清单（不进入本设计）

以下能力曾有讨论，v0.5 明确不做；如需实现，另立项目或插件：

- 复杂仪表盘、分析视图、时间线 UI、diff；
- Hook/适配器/自动工具调用捕获；
- 自动合并、相似度、候选状态、预算；
- 远程公网部署、多租户、完整认证体系（仅保留最小 Bearer）；
- PNG/DOT 导出；
- 集群/高可用/任务队列；
- 自动攻击路径推理；
- 自动翻译节点内容（语言由 Agent 按用户语言决定，服务端不翻译）；
- 跨 chain 的图内边（跨任务关系只用 communication + refs 表达，不画线）。

---

## 附录 A：显著性规则 JSON Schema（草案）

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["version", "rules"],
  "properties": {
    "version": { "const": 1 },
    "rules": {
      "type": "array",
      "maxItems": 50,
      "items": {
        "type": "object",
        "required": ["id", "match", "kind"],
        "properties": {
          "id": { "type": "string", "pattern": "^[a-z0-9_-]{1,40}$" },
          "description": { "type": "string" },
          "match": { "type": "string", "maxLength": 512 },
          "flags": { "type": "string", "pattern": "^[ims]*$" },
          "kind": { "type": "string", "pattern": "^[a-z0-9_-]{1,40}$" },
          "title": { "type": "string", "maxLength": 200 },
          "status": { "enum": ["success", "partial", "ready"] },
          "dedupe": { "enum": ["match", "none"] },
          "stop": { "type": "boolean" },
          "max_matches": { "type": "integer", "minimum": 1, "maximum": 10 }
        },
        "additionalProperties": false
      }
    }
  },
  "additionalProperties": false
}
```

## 附录 B：事件示例

```json
{"v":1,"seq":1,"ts":"2026-11-13T02:00:00Z","chain":"levitation","agent":"claude-code","op":"chain.create","client_event_id":null,"data":{"title":"Levitation","agent":"claude-code"}}
{"v":1,"seq":2,"ts":"2026-11-13T02:01:00Z","chain":"levitation","agent":"claude-code","op":"node.add","client_event_id":"n-1","data":{"id":"V1","type":"observation","status":"success","title":"GET /","lines":["LSSF Session Portal"]}}
{"v":1,"seq":3,"ts":"2026-11-13T02:02:00Z","chain":"levitation","agent":"claude-code","op":"node.add","client_event_id":"n-2","data":{"id":"V2","type":"observation","status":"success","title":"枚举端点","lines":["jwks.json / spirit-key.pem"]}}
{"v":1,"seq":4,"ts":"2026-11-13T02:04:00Z","chain":"levitation","agent":"claude-code","op":"observe","client_event_id":null,"data":{"kind":"tool.bash","summary":"GET /api/transcript → 200 POCTF{...}"}}
{"v":1,"seq":5,"ts":"2026-11-13T02:04:00Z","chain":"levitation","agent":"claude-code","op":"milestone.add","client_event_id":null,"data":{"title":"FLAG: POCTF{...}","status":"success","significance":{"kind":"flag","value":"POCTF{...}","rule_id":"flag"}}}
```

## 附录 C：MCP 工具最小 schema（示例）

```json
{
  "name": "graph_add",
  "description": "Record one or more attack steps and their relationships. Call after every action that changes attack state, including failed attempts.",
  "inputSchema": {
    "type": "object",
    "required": ["chain"],
    "properties": {
      "chain": { "type": "string" },
      "client_event_id": { "type": "string" },
      "nodes": {
        "type": "array",
        "items": {
          "type": "object",
          "required": ["type", "status", "title"],
          "properties": {
            "id": { "type": "string" },
            "type": {
              "enum": [
                "observation",
                "indicator",
                "asset",
                "action",
                "exploit",
                "vulnerability",
                "goal",
                "milestone",
                "report",
                "communication"
              ]
            },
            "status": { "enum": ["success", "fail", "partial", "running", "ready", "abandoned"] },
            "title": { "type": "string" },
            "lines": { "type": "array", "items": { "type": "string" } },
            "refs": { "type": "array", "items": { "type": "string" }, "maxItems": 8 },
            "after": { "type": "string" }
          }
        }
      },
      "edges": {
        "type": "array",
        "items": {
          "type": "object",
          "required": ["from", "to"],
          "properties": {
            "from": { "type": "string" },
            "to": { "type": "string" },
            "kind": { "enum": ["success", "fail", "partial", "running", "ready", "abandoned"] },
            "label": { "type": "string" },
            "style": { "enum": ["", "dashed"] }
          }
        }
      }
    }
  }
}
```

`graph_summary`（任务收尾）：

```json
{
  "name": "graph_summary",
  "description": "Close this task canvas: create a REPORT summary node and connect the task frontier to it.",
  "inputSchema": {
    "type": "object",
    "required": ["chain", "title"],
    "properties": {
      "chain": { "type": "string" },
      "title": { "type": "string", "maxLength": 2000 },
      "lines": { "type": "array", "items": { "type": "string" } },
      "status": { "enum": ["success", "partial", "fail", "abandoned"] },
      "node_ids": { "type": "array", "items": { "type": "string" } },
      "client_event_id": { "type": "string" },
      "agent": { "type": "string" }
    }
  }
}
```

## 附录 D：配置

```yaml
# <data_root>/<chain>/significance.yaml  —— 唯一策略配置
version: 1
rules:
  - id: flag
    match: 'POCTF\{[^}\s]{4,}\}'
    kind: flag
    title: "FLAG: {match}"
    status: success
    dedupe: match
    stop: true
```

```yaml
# 环境变量（MCP 进程）
AGG_ROOT: "~/.local/share/attackgraph"
AGG_AGENT: "claude-code"
```

```yaml
# 可选：脱敏配置 <data_root>/redaction.yaml
patterns:
  - 'LEVIT\d*\.[^\s"]+'
  - 'SHAPE\d*\.[^\s"]+'
  - 'session=[^;\s"]+'
  - 'eyJ[\w-]+\.[\w-]+\.[\w-]+'
```

---

## 附录 E：问题域与 v0.10 设计讨论（仅设计，未实现）

> 本附录只记录问题分析与设计候选，**不表示已实现**；在逐项确认前，v0.9 行为保持不变。
> 问题按四个域编号：`A` 工具架构、`F` 前端功能、`N` 节点与绘制、`C` 节点/连线内容。
>
> **2026-11-14 修订**：附录 F 提出产品形态转向“图原生渗透 Agent”。E.1 的架构问题将按附录 F 重新定义（MCP 形态本身被判定为根因）；E.4（内容域）按用户意见暂缓，等待模型与系统提示词能力成熟。

### E.1 工具架构问题（A）

> 本节保留作为问题记录。产品形态转向见附录 F：MCP 的外部可选性是“无法实时记录、归属不清”的根因；v1.0 **删除 MCP**，A3/A5/A7 随 MCP 删除而消失或重定义；A1（任务生命周期）用户决定**不引入**；A2（agent provenance）与 A4（全局上下文）仍可作为 Agent 内部能力候选。

#### A1. 任务生命周期没有建模

- **现状**：chain 只是一个名字，外加 `title` / `agent` / `revision`；没有任务状态、所有者、父子任务、开始/结束时间。
- **问题**：Claude 多任务与 Strix 多 agent 都依赖“任务”概念，但服务端无法区分“正在进行的任务”“已完成的任务”“某 agent 的任务”；根 agent 只能靠命名约定和人工记忆协调；重名/近似命名的画布难以合并。
- **设计方向（候选）**：
  - 为 chain 增加元数据：`agent`、`parent`、`goal`、`status = active | closed`、`created_seq`、`updated_seq`；
  - `graph_open` 写入/更新元数据；`graph_summary` 可附带 `close=true`，或新增 `graph_close`；
  - `graph_chains` 支持按 `agent` / `status` / `parent` 过滤，并返回最近活动时间；
  - 前端侧栏按 agent/父任务分组，已完成任务折叠。
- **待确认**：任务关闭是否必须显式 `graph_close`，还是由 `graph_summary` 自动关闭。

#### A2. 节点缺少来源（agent provenance）

- **现状**：事件封套有 `agent`，但投影后的节点没有 `agent` 字段；渲染、快照、状态都无法显示“这个节点是谁写的”。
- **问题**：多 agent 场景无法按 agent 过滤/着色/审计；根 agent 无法判断某结论来自哪个子任务；前端也无法展示归属。
- **设计方向（候选）**：投影时从事件填充只读字段 `agent`，可选 `created_seq` / `updated_seq`；不新增事件类型，回放自然得到；MCP 读取接口返回该字段；渲染可在 footer 显示代理简称，前端可按 agent 过滤。
- **影响面**：投影、快照、MCP schema、渲染、测试。
- **待确认**：是否把 `agent` 暴露在节点卡片上，还是只在筛选/详情中显示。

#### A3. 跨任务引用是单向的，且没有索引

- **现状**：`communication.refs` 只存在于当前画布节点上，指向其他 chain；没有反向索引。
- **问题**：根 agent 想知道“哪些任务使用了我/子任务的结论”时必须逐 chain 扫描；前端只能从引用方跳到被引用方，不能反向定位。
- **设计方向（候选）**：
  - `graph_status` / `graph_chains` 增加派生的 `refs_out` / `referenced_by`；
  - 引用解析不要求目标 chain 已存在（允许先引用后创建），但状态中标出 `dangling refs`；
  - 前端在任务总览中把 refs 画成有向边。
- **待确认**：是否允许悬空引用；是否需要在写入时校验目标存在。

#### A4. 根 agent 缺少跨任务上下文

- **现状**：`graph_status` 只作用于单个 chain；`graph_chains` 只有计数。
- **问题**：Strix 根 agent 要汇总多个子任务时，必须逐个 chain 查询；没有“本次 engagement 的所有任务、running、缺失总结、引用关系”的聚合视图。
- **设计方向（候选）**：新增只读的全局上下文（例如 `graph_status` 不传 chain 时返回所有任务摘要），字段包括：每个 chain 的 status/owner/最近总结/dangling refs/running 数量；仍遵守“服务端不做语义判断”。
- **待确认**：是扩展 `graph_status` 还是新增 `graph_overview`。

#### A5. 事件与工具的演进策略

- **现状**：v0.9 删除 lane 时，旧 `lane.*` 事件在回放时跳过并记 warning；规则中的旧 `lane` 字段被忽略。
- **问题**：缺少正式的 schema 版本迁移规则；未来增加 `relation`、`agent`、任务元数据时，旧日志与新日志的兼容边界需要写清。
- **设计方向（候选）**：
  - 事件 `v` 保持 1，新增字段一律**可选且回放时可缺省**；
  - 删除操作只从写入面删除，回放保留“跳过 + warning”策略；
  - 明确“历史兼容保证只保留一个主版本”，跨两个大版本的日志需离线迁移；
  - 为新增的派生字段（agent/时间戳）说明它们不进日志、由回放计算。
- **待确认**：兼容窗口长度。

#### A6. 规则生命周期

- **现状**：规则在 chain 首次打开时读取并缓存；修改 `significance.yaml` 需重启 daemon。
- **问题**：多任务并行时，调整规则成本高；无法通过 MCP 预览规则。
- **设计方向（候选）**：只读工具 `graph_rules`（列出 rule id/描述/命中统计）；可选热加载或按 chain 重新加载；写权限仍归人类。
- **待确认**：是否值得为此增加工具/文件监听复杂度。

#### A7. MCP 响应形状不统一

- **现状**：Claude（stdio）拿到结构化对象；Strix 通过 `call_mcp` 拿到序列化文本；部分工具（status）已返回 JSON 对象，部分返回字符串。
- **问题**：跨宿主提示词/日志难以统一；错误字段/`warnings` 的呈现方式不一致。
- **设计方向（候选）**：定义统一的紧凑 JSON 响应封套（`revision`、`warnings`、`ids`…），stdio/HTTP 不做差异化裁剪；文档明确“工具内容语言”与“响应字段语言”分离。
- **待确认**：是否保持现状，只在 Skill 中适配。

### E.2 前端功能问题（F）

#### F1. 缺少任务总览（task overview）

- **现状**：查看器左侧是 chain 列表，主区是多画布窗格；`communication.refs` 只在窗格底部以 chip 出现。
- **问题**：无法一眼看到“本次 engagement 有哪些任务、谁引用了谁、哪些任务没有总结、哪些引用悬空”；多任务之间仍是孤立窗格。
- **设计方向（候选）**：新增“总览”模式：以 chain 为节点、refs 为有向边绘制任务图；点击任务节点打开对应画布；可按 agent/status 分组；与画布视图切换。
- **待确认**：总览用现有 SVG 渲染器（需要把 chain 投影成虚拟图）还是前端单独绘制。

#### F2. 画布不可交互

- **现状**：每个画布是 `<img>`，节点不可点击；引用 chip 只能打开目标画布，不能定位到目标节点。
- **问题**：无法点节点看详情、无法高亮引用/被引用节点、无法从引用直接跳到源节点；大图中人工查找成本高。
- **设计方向（候选）**：
  - 用 inline SVG / `<object>` + 点击命中区域，保持只读；
  - 点击节点：显示侧栏详情（title/lines/refs/agent/seq）；
  - 点击 ref：打开目标画布并滚动/高亮目标节点；
  - 点击边：显示 label/kind。
- **待确认**：inline SVG 与现有 `<img>` 的兼容/性能权衡；是否需要服务端提供节点坐标（可从 SVG 解析或新增 JSON 布局接口）。

#### F3. 缺少缩放、适应宽度、全屏、概览

- **现状**：画布按 SVG 原始宽度显示在可滚动窗格中；宽图需要大量横向滚动。
- **问题**：大图（数千像素宽）阅读困难；多窗格并排时每格更窄。
- **设计方向（候选）**：每窗格提供 zoom in/out、fit width、1:1、fullscreen；记忆缩放；可选 minimap。
- **待确认**：缩放是浏览器 CSS transform 还是服务端按 zoom 重渲染（确定性要求）。

#### F4. 缺少筛选与搜索

- **现状**：全部节点/边都渲染。
- **问题**：多任务画布内节点多时，无法只看失败路径、里程碑、某类型节点或某 agent 的节点。
- **设计方向（候选）**：按 agent / type / status / milestone / summary / 文本搜索过滤；过滤后边是否保留“边界节点”需定义；过滤是前端视口行为还是导出参数。
- **待确认**：过滤是否影响确定性导出（建议只影响查看器，导出仍全量）。

#### F5. 侧栏元数据与排序不足

- **现状**：chain 列表按名字排序，显示 title/agent/节点数/边数/总结数/revision。
- **问题**：任务多时难以找到“最近的/未完成的/我的”任务；没有按 agent/父任务分组。
- **设计方向（候选）**：增加 `status`、最近活动时间、最近总结标题、引用数；分组与排序；搜索。
- **依赖**：A1 的任务元数据。

#### F6. 多视图状态与错误处理

- **现状**：打开的画布存在 localStorage；每 10s 轮询列表；每画布独立 SSE。
- **问题**：布局不可分享（URL 不包含打开集合）；某个画布流断开/404 时只有全局状态；不能暂停跟随；不能拖拽重排窗格。
- **设计方向（候选）**：URL 状态 `?chains=a,b`；每窗格连接状态；暂停/恢复跟随；失败提示与重试；可选排序持久化。
- **待确认**：分享链接是否属于“只读查看器”范围。

#### F7. 版本历史与 diff

- **现状**：只显示当前 revision；后端支持 `?rev=N` 读取已缓存快照。
- **问题**：无法回看任务推理过程，无法对比两个 revision 的节点/边变化。
- **设计方向（候选）**：revision 滑杆；两步对比（新增/删除/状态变化高亮）；依赖事件回放或缓存策略。
- **待确认**：是否属于核心；可能列入非核心。

#### F8. 可访问性与小屏

- **现状**：深色主题；grid 在窄屏退化为单列；SVG 横向滚动。
- **问题**：键盘导航、ARIA 标签、颜色对比、触屏缩放未定义。
- **设计方向（候选）**：窗格/按钮键盘可达；状态不只靠颜色（已有徽章）；提供 fit-width 默认。
- **待确认**：优先级。

### E.3 节点与绘制问题（N）

#### N1. 无连线节点全部堆在第 0 列

- **现状**：分层只由边决定；无边的节点 rank 0，按插入顺序垂直堆叠。
- **问题**：探索早期或未被连接的证据会形成很高的第一列，且与有边节点混在一起。
- **设计方向（候选）**：
  - 在画布左侧增加“未连接”区域/轨道（不是 lane，只是布局提示）；
  - 或对无边节点按插入时间分散到多列（会暗示不存在的关系，不推荐）；
  - 或在 `graph_status` 中明确提示补边（已有 isolated hint）。
- **待确认**：视觉上分区还是仅提示。

#### N2. 总结节点（REPORT）不突出，且与后续节点同列

- **现状**：总结与普通节点同形状、同尺寸；rank = 前沿 +1，可能与下一批节点同列。
- **问题**：任务结果是图的核心阅读目标，但现在需要靠类型标签辨认；多任务并排时总结混杂。
- **设计方向（候选）**：在保持“所有节点同形状”的原则下，用更强的头部/徽章/边框强调 REPORT；可选把任务总结固定在任务子图的最右侧；提供“只看总结/里程碑”的概览模式。
- **待确认**：是否允许为 REPORT 引入有限的视觉差异（不违背类型不靠形状的原则）。

#### N3. 大图缺少聚合/折叠

- **现状**：一个任务内所有节点全部展开。
- **问题**：节点多时图仍然宽大；失败分支、重复尝试淹没主路径。
- **设计方向（候选）**：
  - 概览模式：只显示 REPORT、milestone、goal 与主路径；
  - 按失败分支折叠成“失败尝试 ×N”占位节点，点击展开；
  - 折叠是查看器视图状态，不改变导出。
- **待确认**：折叠分组依据（边/类型/状态）需要定义。

#### N4. 节点高度无上限

- **现状**：节点高度由 `lines` 行数决定，最多可换行到很大。
- **问题**：一条长输出会撑高整行，破坏布局并挤压其他节点。
- **设计方向（候选）**：渲染最多展示 N 行（建议 4–6），多余显示 `… +K lines`；完整内容在快照/详情中；`graph_add` 对超长 lines 返回 warning（可关联 C7）。
- **待确认**：N 的取值与是否可配置。

#### N5. 边路由与标签

- **现状**：相邻列用 S 曲线；跨列长边经中间列空闲带；回边走底部走廊；标签避让节点和已放置标签。
- **问题**：
  - 多条长边可能共用/交叉于同一空闲带；
  - 边标签可能压线，且没有边-边避让；
  - 回边在下方走廊可能很长且远离源/目标；
  - 没有端口选择（源/目标固定中点）。
- **设计方向（候选）**：
  - 长边引入 dummy 节点/虚拟通道，参与分层与排序；
  - 标签候选位置增加“沿边滑动”；
  - 源/目标端口按边序选择上/中/下，减少重叠；
  - 回边可选择上方或下方走廊，按当前布局最小化长度。
- **待确认**：是否保持纯函数与确定性（必须保持）。

#### N6. 底部边计数与实际绘制不一致

- **现状**：footer 的 `edges` 使用 projection 全量边数；渲染时过滤掉端点 archived 的边。
- **问题**：数字与画面不一致。
- **设计方向（候选）**：footer 分别给出 `drawn` / `total`，或只显示可绘制边数；Markdown 快照保持全量并标注 archived。
- **待确认**：无。

#### N7. 引用 chip 的展示

- **现状**：communication 节点 footer 显示第一条 ref + `+N`，超长截断。
- **问题**：多条引用不可见；长 chain 名截断后难以辨认；不可点击。
- **设计方向（候选）**：保持单 chip + 数量；在交互式查看器中点击展开全部；或改为节点内一行 refs 列表（会增加高度）。
- **依赖**：F2。

#### N8. 布局的美学与确定性

- **现状**：4 轮 barycenter；列宽/行距固定；同层按插入顺序回退。
- **问题**：某些图仍交叉严重；列宽由最宽节点决定，可能浪费空间；无“重心对齐/紧凑化”后处理。
- **设计方向（候选）**：增加确定性的列内紧凑化与边交叉计数优化；允许节点宽度分档而非统一列宽；保持逐字节确定。
- **待确认**：质量收益 vs 复杂度。

### E.4 节点与连线内容问题（C）

> **状态：暂缓。** 内容质量强依赖模型能力与系统提示词；按用户意见，待图原生 Agent 的运行时与系统提示词稳定后再处理。以下条目保留作为后续清单。

#### C1. 边缺少结构化关系（relation）

- **现状**：边只有颜色 `kind`（success/fail/…）与自由文本 `label`；`kind` 被文档解释为“目标节点结果语义”，但也可被理解成关系性质。
- **问题**：图的结构语义完全依赖短标签；无法可靠区分 “发现 / 利用 / 导致 / 产出 / 引用”等关系；跨任务汇总和自动分析无法使用边类型。
- **设计方向（候选）**：新增可选 `relation` 枚举，与颜色 `kind` 正交：
  - `discovers`（观测/枚举 → 资产/线索）
  - `exploits`（动作 → 漏洞/资产）
  - `produces`（动作/利用 → 成果/观测）
  - `enables`（前置条件 → 后续动作）
  - `references`（communication → 其他任务，配合 refs）
  - 允许 `other` + label 兜底；
  - 旧边缺省为 `""`/未指定，渲染不受影响；前端/快照显示 relation。
- **待确认**：枚举集合、是否强制、是否升级为事件 v2。

#### C2. 边方向与去重约定不明确

- **现状**：文档只要求“只连因果/时序相关节点”，未规定 from/to 语义。
- **问题**：不同 agent 可能把同一关系画成 A→B 或 B→A；反向重复边导致图冗余。
- **设计方向（候选）**：明确约定 `from = 证据/前置/原因`，`to = 结论/后果/派生`；同一 relation 对只保留一条；渲染对反向重复给出 warning。
- **待确认**：是否在服务端强制去重（可能误删有向语义）。

#### C3. 节点类型语义重叠，Agent 易误用

- **现状**：10 类类型有权威锚点，但缺少“何时不用”的对照表；`observation/indicator/asset/action/exploit/vulnerability` 边界容易混。
- **问题**：同一事实可能被记成 observation 或 indicator；利用动作可能写成 action 或 exploit；根因写成 vulnerability 或 observation。
- **设计方向（候选）**：
  - 在 Skill 与 DESIGN 中增加每类的“使用条件 / 反例 / 最小字段”表；
  - 增加机械 warning：例如 `exploit` 无 vulnerability/CVE 关联、`action` 无目标资产、`vulnerability` 无根因描述等（仅提示，不拒绝）；
  - 不做语义自动分类。
- **待确认**：warnings 的阈值与噪音控制。

#### C4. 状态语义在“动作”和“观测”上不一致

- **现状**：status 统一表示过程状态；`success` 对观测和动作都可用。
- **问题**：观测的 `success` 到底表示“查询成功”还是“拿到了有价值信息”？`fail` 是请求失败还是结论否定？`partial` 的含义不稳定。
- **设计方向（候选）**：
  - 明确 status 描述“该节点所代表动作/观测的结果”，并提供按类型的解释表；
  - `ready` 只用于计划/待验证，不用于已发生事实；
  - `running` 只用于进行中的动作，不用于静态观测；
  - 任务级否定结论用总结节点 `status=fail`，不是把事实节点改成 fail。
- **待确认**：是否允许 `running` observation。

#### C5. milestone / report / goal / communication 的边界

- **现状**：四类都与“重要信息”相关，Skill 有描述但无严格决策树。
- **问题**：Agent 可能用 milestone 代替总结、用 report 记录普通观测、用 communication 记录普通节点，导致类型失去信息量。
- **设计方向（候选）**：明确决策树：
  - `goal`：任务开始时的目标/子目标（可选，不是成果）；
  - `milestone`：人工规则命中的关键成果（flag/root/凭据），通常自动生成；
  - `report`：任务收尾总结（`graph_summary` 自动创建）；
  - `communication`：跨任务信息引用（必须带 refs，否则建议用普通节点）。
- **待确认**：是否对无法满足条件的 communication/milestone 给 warning。

#### C6. 节点粒度与重复

- **现状**：没有粒度约束；Skill 建议“一件事一个节点”。
- **问题**：有的 agent 为每个命令建节点，有的把整个阶段塞进一个节点；同一事实重复记录；跨任务重复记录同一证据。
- **设计方向（候选）**：
  - 定义粒度：一个节点 = 一次可陈述的状态变化（动作+结果）或一条独立证据；
  - 不建议“开始/结束”两个节点；用 `graph_update` 推进；
  - 同一任务内按 title+关键证据去重（人工或 warning）；
  - 跨任务重复信息用 communication + refs，而不是复制节点。
- **待确认**：是否提供 `graph_status` 的重复候选提示（机械相似度不在核心范围）。

#### C7. lines 内容膨胀

- **现状**：每节点最多 200 行、每行 2000 字符；Agent 常把工具输出塞进 lines。
- **问题**：节点巨大、渲染拥挤、快照冗长；真正证据被噪声淹没。
- **设计方向（候选）**：
  - 写入时对 `lines` 数量/长度给 warning；
  - Skill 强制“关键证据 1–5 行；原始输出用 graph_observe”；
  - 节点渲染截断 + 详情展开（关联 N4）。
- **待确认**：warning 阈值。

#### C8. 语言一致性

- **现状**：服务端不翻译、不校验；Skill 要求跟随用户语言。
- **问题**：中英混杂、同一图中术语不一致。
- **设计方向（候选）**：保持服务端不做语言判断；Skill 增加自检；可选在 `graph_status` 中对明显的脚本混杂给 warning（机械检测，容易误报，优先级低）。
- **待确认**：是否需要。

#### C9. 总结内容质量

- **现状**：`graph_summary` 只校验 title 非空；lines 可选。
- **问题**：总结容易写成“完成了测试”或复制全部明细，失去交接价值。
- **设计方向（候选）**：Skill 给出结构：title = 结果；lines = 关键证据 / 影响 / 下一步依据（1–3 条）；渲染突出 REPORT（关联 N2）。
- **待确认**：是否在工具层要求最少 `lines`（不建议硬性）。

#### C10. refs 的有效性

- **现状**：refs 只校验格式；不要求目标 chain/node 存在（跨画布无法强校验）。
- **问题**：拼写错误、指向已归档节点、悬空引用会让前端跳转失败。
- **设计方向（候选）**：`graph_status` / 前端标记 `dangling refs`；导出时保留原文并标注；不自动修复。
- **待确认**：是否在写入时允许悬空（建议允许，便于跨 agent 先后创建）。

### E.5 优先级建议（讨论）

> v1.0 已转向图原生 Agent（附录 F），本表只保留作为问题记录；实际实施顺序以 **F.7** 为准。
> 已变更：A1 任务生命周期**不引入**；C 域**暂缓**；A3/A5/A7 随 MCP 删除而消失或重定义。

| 优先级 | 条目                            | 理由                                         |
| ------ | ------------------------------- | -------------------------------------------- |
| P0     | A2 节点 agent 归属              | 多 agent 可读/可过滤的候选能力（Agent 内部） |
| P0     | N4 节点高度上限 + C7 lines 提示 | 直接改善拥挤与可读性（C7 暂缓，N4 保留）     |
| P1     | F1 任务总览 + F2 节点交互       | 前端核心体验                                 |
| P1     | N1/N2/N5/N6/N7 绘制问题         | 换 ELK 布局后仍需处理的阅读/交互问题         |
| P2     | F3/F4 缩放与筛选                | 由前端选型一并解决                           |
| —      | C 域全部                        | 暂缓，等待模型与系统提示词稳定               |
| —      | A1/A3/A5/A7                     | 不引入 / 随 MCP 删除消失                     |

### E.6 原待拍板项（已部分决策）

> 最新决策见 **F.8**；以下仅保留原始问题。

1. 节点是否暴露只读 `agent` 字段，并在卡片上显示？（候选，未决）
2. 边是否新增 `relation` 枚举？（暂缓，归属 C 域）
3. 任务是否需要显式 `closed` 状态？（**否**）
4. 查看器是否升级为可交互视图？（**是，但只读交互**，见 F.6.1）
5. “总览/折叠/过滤”是查看器视图状态，还是也影响导出？（未决）
6. 内容规则只给 warning，还是硬性拒绝？（暂缓）
7. 四项问题域的优先实施顺序是否按 E.5？（改由 F.7 决定）

---

## 附录 F：v1.0 方向——图原生渗透 Agent 与布局选型（讨论稿）

> **状态：方向讨论，未实现。** 本节回答两个问题：
> 1. 为什么 AttackGraph 不应继续以“可选 MCP 服务”作为主形态；
> 2. 自动节点布局/交互画布应选用什么可二次开发的产品。

### F.1 核心结论

当前形态的根因不是某个工具字段，而是 **MCP 的“外部可选工具”属性**：

- MCP 允许同一个服务接入 Claude、Strix 或其他宿主，但**图归属不明确**：同一张图可能被多个 agent 写入，谁拥有任务、谁负责收尾没有运行时约束；
- MCP 调用是**模型可选**的：模型可以整段工作都不调用 `graph_add`，最后凭记忆补图；节点无法随动作实时产生，只能事后总结；
- 可选 skill 同样是“可以加载、也可以不加载”；绘图纪律无法保证。

因此 v1.0 应改为：**图原生的垂直渗透 Agent（graph-native vertical pentest agent）**。

- **定位是垂直 Agent，不是通用 Agent**：攻击图适合渗透/CTF/攻击推理类任务；其他任务未必需要图，不应强行套用；
- **Agent 与图强耦合**：图是 Agent 的运行时状态，不是外部服务；绘图决策由 Agent 在任务上下文中做出；
- **绘图纪律写入系统提示词**：不是可选 skill，而是系统提示词的一部分；
- **保留 AttackGraph 的核心资产**：事件日志、投影、节点/状态本体、规则/milestone、任务总结、communication refs、确定性导出；
- **不保留 MCP 适配器**（用户决策）：v1.0 不提供 MCP / stdio 桥 / HTTP 查询面；图能力只存在于 Agent 内部。未来若需要外部只读查看，只做导出，不恢复 MCP。

### F.2 目标 Agent 形态

参考 Strix 的核心与前端形态，自研一个渗透 Agent；**默认单 Agent，多 Agent 按需显式开启**（避免简单任务被多 agent 的 token 开销拖累）。

| 能力          | 设计                                                                                                                               |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 运行模式      | **默认单 Agent**；复杂任务在**任务配置**中显式切换为**主从多 Agent**（root orchestrator + specialist subagents）；不做默认多 agent |
| 任务模型      | 每个任务一个画布；单 Agent 按用户任务切换；多 Agent 每个子 agent 一个任务画布，root 使用协调画布                                   |
| 实时记录      | **软提醒**：运行时只在“值得记录”的检查点提示 Agent 判断是否绘制，不自动为每次工具调用建节点；Agent 决定“是否记录”与“记录什么”      |
| 阶段总结      | 任务结果明确时提示生成 `REPORT` 总结；在切换阶段、spawn 子 agent、结束任务前做**软检查**，不阻塞                                   |
| 跨 Agent 信息 | 子任务交接时提示创建 `communication` 节点 + `refs`，并注入接收方上下文；不合并画布                                                 |
| 图上下文      | 每一轮把紧凑的图状态（任务、running、最近节点、refs、缺失总结）注入模型上下文，而不是等模型主动调用 `graph_status`                 |
| 前端          | 任务总览 + 多画布 + **只读交互**（选择/缩放/平移/展开/复制/转移/粘贴）+ 缩放/筛选；TUI 状态栏显示当前任务与图健康度                |
| 模型          | 模型无关；Agent 运行时负责工具循环、沙箱、上下文管理                                                                               |
| 输出          | 确定性 SVG/Markdown 导出；前端与导出共享同一套布局坐标                                                                             |

#### F.2.1 记录判定（软提醒）

不追求“每次工具调用都有节点”，否则图会被细碎、无意义的节点淹没。运行时在每个动作后注入一个轻量检查点，Agent 先判断“是否值得记录”，再决定“记录什么”：

**应当记录（任一成立）**

- 动作改变了攻击状态：获得/失去会话、权限、凭据、文件、网络可达性；
- 产生了新的证据或线索（端口/端点/版本/配置/哈希/flag）；
- 失败尝试有信息价值（被拒原因、WAF/错误差异、可复用结论）；
- 到达阶段边界：子目标完成、切换目标/技术、准备 spawn 子 agent；
- 使用了其他任务/agent 的重要信息（同时创建 communication + refs）；
- 同一件事的状态推进（用 `graph_update`，不新建节点）。

**不应记录**

- 常规轮询、健康检查、无差异的重复请求；
- 已被同一节点覆盖的重复证据；
- 工具噪声、临时重试且无新信息；
- 纯计划/意图（尚未发生）。

**粒度规则**

- 一个节点 = 一次可陈述的状态变化，或一条独立证据；
- 同一件事只用一个节点，用 `graph_update` 推进；
- 不记录“开始/结束”成对节点；
- 一个任务通常 2–8 个节点；过多说明记录过碎，过少说明缺证据。

运行时只提供草稿建议与提示，不自动提交节点，也不因未记录而阻塞（用户决策：**软提醒**）。

#### F.2.2 阶段提示（软检查）

- 切换任务/目标、spawn 子 agent、调用 `agent_finish`/`finish_scan` 前，运行时检查：当前任务是否有 `REPORT` 总结、是否有 running、是否有未解释的 isolated 节点；
- 不满足时**提示**而非阻塞；总结内容仍由 Agent 生成。

#### F.2.3 服务 + 任务，而非启动 + 会话

> **用户决策（2026-11-14）**：CLI 负责**启动与维护服务**；任务管理**全部由 UI 接管**。不做“启动一个 CLI 会话然后对话”的模式。

模型：

```text
attackgraph serve            # CLI 启动/维护常驻服务：任务管理 + Agent 运行时 + 图/布局 + UI 推送
attackgraph task create      # CLI 交互式确认初始任务配置（目标、范围、单/多 Agent、模型、预算…）
  → 服务创建 Task，启动 Agent
  → UI 任务控制台接管：查看、暂停、恢复、取消、打开画布、查看产出物
```

- **Task = 一次渗透任务**：保存配置快照、运行状态、run 目录、图事件日志与产出物；
- CLI 只做两件事：启动/维护服务；在任务启动时通过交互式流程确定初始配置（后续仅保留这一种模式）；
- 任务创建后，**所有任务管理由 UI 完成**（不再要求 CLI 操作任务）；
- UI 的“任务管理”是应用的管理面，与“图只读交互”是两回事：图不允许编辑，但任务可以暂停/恢复/取消；
- 服务可同时承载多个任务；每个任务独立画布、独立 Agent 状态、独立事件序列；
- **图的 chain 仍不引入 owner/parent/closed/活动时间等元数据**；任务状态属于服务层 Task 对象，不写进图模型；
- **服务重启**：运行中的任务标记为 `paused`，`pause_reason = restart`（不自动续跑）；已完成任务只读保留；
- **任务状态（用户决策）**：只保留 `pending / running / paused / completed / cancelled`；删除 `interrupted` 与 `failed`：
  - `paused.pause_reason`：`user`（UI 暂停）或 `restart`（服务重启中断）；
  - `completed.outcome`：`success / partial / error`，用 `error` 承载失败信息与错误摘要；
  - `cancelled.reason`：用户取消原因；
- **初始任务配置文件**：YAML，放在**工作目录**（例如 `./attackgraph-task.yaml`）；CLI 交互值优先级高于配置文件；
- **profile 不允许内联在任务文件**：profile 定义在全局配置目录，任务文件只用 `profile: <name>` 引用；
- **UI 任务管理**：支持用已有配置文件/已有任务配置新建任务；删除任务时**同时删除 run 目录与全局漏洞索引中该任务的条目**（不存在“保留快照”的删除语义，避免重启扫描后任务复活）；
- **定位**：AttackGraph 是一个本地应用，浏览器是它的客户端，不是对外服务；本地后端仅监听 loopback，Web 客户端与 CLI 都通过它访问。

任务配置（工作目录，示意）：

```yaml
version: 1
profile: web-external # 只引用，不内联定义
task:
  name: "example.com 外部评估"
  targets: ["https://example.com"]
  mode: single # single | multi
  model: "..." # provider/model
  budget:
    max_usd: 20
    max_turns: 200
  concurrency: # 每任务上限
    max_agents: 4
    max_sandboxes: 2
  sandbox:
    image: "attackgraph/pentest:latest"
```

全局配置（`~/.config/attackgraph/config.yaml`，示意）：

```yaml
profiles:
  web-external:
    budget: { max_usd: 20, max_turns: 200 }
    concurrency: { max_agents: 4, max_sandboxes: 2 }

limits: # 全局总上限（跨任务）
  max_concurrent_tasks: 2
  max_total_agents: 8
  max_total_sandboxes: 4
```

配置优先级（高 → 低）：**CLI 交互值 > 任务 YAML > profile > 全局默认**。

对前端的影响：

- 需要“任务列表/控制台”视图：状态、目标、模式、预算、开始/结束时间、暂停原因/完成结果、产出物入口；
- 任务是画布的上层分组；打开任务 → 查看其画布/多画布；
- 任务运行中实时更新画布；任务结束后保留只读结果；
- UI 负责新建（从已有配置）、暂停/恢复/取消、删除（连同 run 目录与索引条目）；图本身仍只读。

#### F.2.4 任务产出物与报告（参考 Strix，独立实现）

> Strix 采用 **Apache-2.0**。我们只参考其**信息结构与字段设计**，在 TypeScript 中独立实现；不直接复制源码或文案。若未来复用任何代码/文本，必须按 Apache-2.0 保留 LICENSE/NOTICE 与归属说明。

建议的每个 Task 目录结构：

```text
runs/<task-id>/
  run.json                 # 任务配置快照 + 状态 + 时间戳 + 错误摘要
  events.jsonl             # 图事件日志（唯一真相）
  layout.json              # 当前 revision 的 ELK 布局缓存
  task_summary.md          # 任务总结（面向客户）
  vulnerabilities/
    <vuln-id>.md           # 每个确认漏洞一份报告
  vulnerabilities.json     # 漏洞列表（id/title/severity/confidence/...）
  vulnerabilities.csv      # 方便表格查看的索引
  coverage.json            # 测试面覆盖与 needs_follow_up（可选）
  report.sarif             # 可选：SARIF 输出
```

**数据存储职责（三类目标，不要混用）**：

| 目标         | 位置                                                                                                                      | 角色                                                                              | 生命周期                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------- |
| 任务快照     | 当前工作目录 `<cwd>/runs/<task-id>/`                                                                                      | 唯一真相：事件、产出物、workspace、报告文件；Docker bind mount 来源；可整目录导出 | 随任务创建；删除任务时整目录删除              |
| 全局漏洞索引 | `$XDG_DATA_HOME/attackgraph/attackgraph.db`（默认 `~/.local/share/attackgraph/`，可用 `ATTACKGRAPH_DB_PATH`/`--db` 覆盖） | 派生读模型：跨任务、跨工作目录的漏洞检索/筛选/统计；**不是唯一真相**              | 可随时从 run 目录重建；删除库文件不丢任务数据 |
| 全局配置     | `~/.config/attackgraph/config.yaml`                                                                                       | 可复用的 profile、全局 limits 与默认值                                            | 用户维护，与任务数据无关                      |

- 任务列表与漏洞管理都只展示**当前工作目录**的 `runs/`：UI 查询漏洞时固定带 `scope=current`，不会显示其他工作目录的任务名或漏洞。全局索引仍保留跨目录数据，供 API (`scope=all`) 与 `attackgraph index scan` 等显式全局查询使用。
- 索引写入：任务完成后从 `vulnerabilities.json` 同步；后端启动时重扫当前工作目录并清理已不存在的 run 目录；`attackgraph index scan` 可手动导入其他工作目录。
- SQLite 使用 WAL，允许不同工作目录的多个后端实例共享同一个全局索引。

**任务总结**（参考 Strix `finish_scan` 的四段式，独立撰写）：

- `executive_summary`：面向非技术管理层，风险态势、业务影响、关键高危、总体修复主题；
- `methodology`：遵循的框架（OWASP WSTG / PTES / NIST 等）、测试类型（黑/灰/白盒）、范围与限制；
- `technical_analysis`：按严重度汇总发现与系统性根因，不重复单条漏洞的证据；
- `recommendations`：按立即/短期/中期分组的具体修复建议与复测指引；
- 输出规则：正式、第三人称、客观；不泄露内部路径/agent/sandbox/系统提示词/内部 ID；使用 Markdown。

**漏洞报告**（参考 Strix `create_vulnerability_report` 的字段，**不裁剪**）：

- 核心：`title`、`description`、`impact`、`target`、`technical_analysis`、`poc_description`、`poc_script_code`、`remediation_steps`、`evidence`、`assumptions`、`counterevidence`、`confidence`、`severity_change_conditions`、`fix_effort`；
- 评分：`cvss_breakdown`（8 项指标派生 CVSS，而不是凭感觉给分）、`severity`；
- 定位：`endpoint` / `method` / `cve` / `cwe` / `code_locations`（白盒时）；
- 原则：一个确认漏洞一份报告；只在有可复现 PoC 和明确安全影响时创建；不重复上报；不把侦察事实当漏洞；
- 字段不裁剪：上述字段全部保留；`coverage.json` 与 `report.sarif` 也纳入产出物；
- 输出规则同任务总结：正式、可交付、Markdown、不泄露内部信息。

**与 AttackGraph 的关系**：

- 任务总结节点（`REPORT`）与 `task_summary.md` 同源：图上的总结节点用于可视阅读，Markdown 用于交付；
- 漏洞报告可作为任务节点（`vulnerability` / `exploit` / `milestone`）的详情，或在任务结束时由 Agent 归档；
- 图事件日志与报告产物分离：图用于推理/回放，报告用于交付；两者都从同一任务状态派生。

**UI**：

- 任务控制台展示任务总结与漏洞列表（按严重度/置信度排序）；
- 点击漏洞进入详情（Markdown 渲染）；
- 支持导出整个任务目录或单个报告。
- **版权合规（用户决策）**：仓库增加项目级 `THIRD_PARTY_NOTICES.md`，记录参考了 Strix（Apache-2.0）的结构/字段；若复用任何代码或文本，保留 LICENSE/NOTICE 与归属说明。

### F.3 与现有 AttackGraph 的关系

| 资产                                               | v1.0 处理                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------- |
| 事件日志 + 投影                                    | **保留**，作为 Agent 内部状态与可回放真相；不再需要独立 daemon 暴露 |
| 节点/状态/类型本体                                 | **保留**                                                            |
| 规则/milestone                                     | **保留**；规则文件仍由人维护，可在 Agent 内热加载                   |
| `graph_summary` / communication refs               | **保留**，改为运行时内建操作                                        |
| MCP / stdio 桥 / HTTP / SSE                        | **删除**；不做可选适配器                                            |
| 多任务画布 / 前端查看器                            | **保留并升级**（见 F.5/F.6）                                        |
| Skill 作为可选加载                                 | **改为系统提示词的一部分**；保留一份人类可读的规范文档              |
| 任务生命周期元数据（closed/owner/parent/活动时间） | **不引入**（用户决策）；任务靠画布与上下文区分，不增加元数据模型    |

### F.4 参考 Strix 与自研取舍

Strix 值得参考的部分：

- 单进程 Agent 核心 + Docker 沙箱；
- OpenAI Agents SDK 风格的 agent loop 与工具注册；
- root + specialist 的多 agent 编排、消息、子 agent 生命周期；
- 内置 skills 目录与系统提示词拼装；
- CLI/TUI 与运行产物（run dir、报告）；
- 前端/查看器的信息架构。

三种路线：

| 路线                  | 优点                                                                                                                                                             | 缺点                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| **Fork Strix** 后改造 | 最快；沙箱、多 agent、TUI 现成                                                                                                                                   | 与上游分叉；需理解其大代码库；许可与升级管理 |
| **全新自研**          | 完全控制；图原生循环更干净                                                                                                                                       | 需重做沙箱、编排、上下文、TUI，周期长        |
| **混合（建议）**      | 以 Strix 为参考/可选运行底座，先做“图原生 Agent 模块”（图状态 + 记录提示 + 总结提示 + 上下文注入 + 前端），再决定自研或替换底座；默认单 Agent，多 Agent 显式开启 | 需要清晰边界，避免与 Strix 内部耦合过深      |

建议的模块边界：`attackgraph-core`（事件/投影/规则/布局/导出）保持独立库；`attackgraph-agent`（图原生运行时）依赖 core；`attackgraph-ui`（前端）只依赖投影/布局 JSON；如果基于 Strix，Strix 只提供沙箱/agent loop/编排，不拥有图状态。

> **用户决策（2026-11-14）：全栈 TypeScript + `@openai/agents`（TS），参考 Strix 实现。** 因此 **Fork Strix（Python）不可行**；v1.0 采用 **全新自研 TypeScript 实现**，Strix 作为架构、编排、沙箱、TUI/前端 UX 的参考实现。现有 Python 版 AttackGraph 仅作为历史/行为参考；**不保留 Python 运行时与黄金输出生成器**，v1.0 的黄金样本由 TS 测试自建。

### F.5 自动布局产品调查

目标：**自动分层（Sugiyama）布局、减少边交叉、支持节点/边自定义与交互、可二次开发、许可可接受**。

| 产品/库                          | 许可            | 定位                           | 优势                                                                                            | 局限                                                                | 结论                    |
| -------------------------------- | --------------- | ------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------- |
| **ELK / elkjs**                  | **EPL-2.0**     | 分层布局引擎（Java + JS/WASM） | 140+ 布局选项；compound/hierarchical；端口；`ORTHOGONAL`/`SPLINES` 路由；交叉最小化；Web Worker | 体积较大；选项复杂；确定性需固定版本与参数                          | **首选布局引擎**        |
| **Graphviz `dot`**               | **EPL-1.0/2.0** | 经典分层布局                   | 成熟的 Sugiyama；spline 路由；cluster；按模型顺序 tie-break；JSON 坐标输出；WASM/原生           | 样式需自己画；compound+端口+正交+边标签组合有限；跨版本确定性不保证 | **基准/后备；导出可选** |
| **dagre / @dagrejs/dagre**       | MIT             | 轻量分层布局                   | 小、快、React Flow 生态成熟                                                                     | 无端口/compound；大图慢；维护弱；边路由能力有限                     | 不作最终引擎            |
| **d3-dag**                       | MIT             | TS DAG 布局                    | Sugiyama 等多种算法；dagre 兼容 API                                                             | 轻维护；生态小                                                      | 备选                    |
| **MSAGL**                        | MIT             | .NET 分层布局                  | Sugiyama 质量高                                                                                 | .NET 栈；维护弱                                                     | 不采用                  |
| **AntV G6 v5**                   | MIT             | 完整图可视化引擎               | 内置 dagre/antv-dagre；combo；交互/插件/主题；中文文档                                          | 分层质量不如 ELK/Graphviz；自定义节点自由度受引擎约束               | 备选（未选）            |
| **React Flow + elkjs**           | MIT + EPL-2.0   | React 节点/边画布              | 自定义节点卡片/交互最好；ELK 提供布局；社区常见组合                                             | 需要自己做布局集成/测量；React 栈                                   | **选定**                |
| **Cytoscape.js + ELK/dagre**     | MIT + 插件许可  | 图分析/交互                    | 事件模型成熟；compound；适合中等规模                                                            | dagre 扩展慢；样式/布局需插件                                       | 备选（大图/分析）       |
| **JointJS / X6 / GoJS / yFiles** | 混合/商业       | 商业级图编辑                   | 分层与交互完整                                                                                  | 许可/成本；部分闭源                                                 | 预算允许时再评估        |

关键结论：

1. **布局引擎选 ELK（elkjs）**：它是唯一同时覆盖分层、compound、端口、正交/样条路由、交叉优化且可嵌入前端的成熟开源方案；
2. **Graphviz `dot` 作为基准与后备**：用于对比布局质量、生成经典样式；不作为唯一运行时依赖；
3. **dagre 不作为最终布局**：适合小型原型，但端口/compound/大图能力不足；
4. **前端建议 React Flow + ELK**：自定义节点卡片（状态头、类型、lines、refs）与交互最自由，符合“Strix 式优雅前端”的目标；若希望单库 all-in-one、减少 React 依赖，则选 **G6 v5**；
5. **单一布局源**：布局坐标只计算一次（见 F.5.2），交互视图与确定性导出复用同一份坐标，禁止前端 ELK、后端 Graphviz 各算一套。

ELK 的推荐起步参数（待验证）：

```text
elk.algorithm = layered
elk.direction = RIGHT
elk.edgeRouting = ORTHOGONAL   # 或 SPLINES
elk.layered.nodePlacement.strategy = NETWORK_SIMPLEX
elk.layered.crossingMinimization.strategy = LAYER_SWEEP
elk.layered.spacing.nodeNodeBetweenLayers = 100
elk.portConstraints = FIXED_ORDER   # 总结汇聚/多端口时
```

注意事项：

- **确定性**：固定 elkjs 版本与选项；ELK 历史版本存在随机/策略重排导致的不稳定，需用黄金 SVG/坐标哈希验证；
- **度量**：节点宽高来自确定性文本宽度表（导出）或前端测量（交互）；两者需对齐，否则坐标不一致；
- **边标签**：优先使用 ELK 的 edge label 预留空间；若自行放置，需把标签作为布局约束或后处理避碰；
- **长边**：ELK 会用虚拟节点跨层路由，天然减少“穿过节点/多条长边同轨”的问题；
- **性能**：中等图（50–200 节点）在 Web Worker 中布局；大图可降级为 dagre 或按任务画布拆分（与“一任务一画布”一致）。

#### F.5.1 可查看的实际产图示例（待用户评估）

> 选型不只看参数，先看实际产图。以下为可在线查看的官方/公开示例；ELK Live 偶发 503，可用 JointJS 的 ELK 示例替代。

| 产品                        | 链接                                                                            | 重点观察                                 |
| --------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------- |
| **ELK（JointJS 示例）**     | <https://www.jointjs.com/demos/elk-layout>                                      | 分层排布、正交连线、嵌入节点、边标签     |
| **ELK Live（官方）**        | <https://rtsys.informatik.uni-kiel.de/elklive/>                                 | 交互切换布局算法与选项（可能临时不可用） |
| **G6 · antv-dagre**         | <https://g6.antv.antgroup.com/en/examples/layout/dagre/antv-dagre>              | 左右分层、正交/折线边、可拖拽/缩放       |
| **G6 · 示例总览**           | <https://g6.antv.antgroup.com/en/examples>                                      | 节点样式、交互、combo、插件              |
| **React Flow · 功能总览**   | <https://reactflow.dev/examples/overview>                                       | 自定义节点/边、分组、小地图、工具条      |
| **React Flow · ELK 多端口** | <https://reactflow.dev/examples/layout/elkjs-multiple-handles>                  | 端口固定顺序、减少交叉的写法             |
| **Graphviz · Edotor**       | <https://edotor.net/>                                                           | 直接编辑 DOT，查看 dot 引擎产图          |
| **Graphviz · Gallery**      | <https://graphviz.org/gallery/>                                                 | 经典分层/簇/样条边风格                   |
| **dagre-d3**                | <https://dagrejs.github.io/project/dagre-d3/latest/demo/interactive-demo.html>  | 经典 dagre 分层与交互                    |
| **d3-dag · Sugiyama**       | <https://erikbrinkman.github.io/d3-dag/documents/examples.html?layout=sugiyama> | 纯 JS 分层布局效果                       |
| **Cytoscape.js · Demos**    | <https://js.cytoscape.org/#demos>                                               | ELK/dagre/klay、compound nodes           |
| **yFiles（商业）**          | <https://www.yfiles.com/demos/showcase/layoutstyles/>                           | 分层/正交/有机布局的质量上限             |
| **GoJS（商业）**            | <https://gojs.net/latest/samples/ldLayout.html>                                 | LayeredDigraphLayout 交互示例            |

#### F.5.2 “单一布局源”是什么意思

布局计算会产出每个节点的 `x/y`、`width/height` 和每条边的折点/控制点。如果前端用 elkjs 算一次、后端导出又用 Graphviz 算一次，同一张图会出现两套位置，甚至连线走向不同。所谓“单一布局源”就是：**只选一个地方算坐标，所有视图/导出都用它**。

两个可选实现：

| 方案                      | 做法                                                                                                                  | 优点                               | 代价                                              |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------- |
| **A. 服务端布局（建议）** | Agent/后端用固定版本的 ELK（elkjs/Node 或 Java ELK）按 revision 计算坐标，缓存为 `layout.json`；前端和 SVG 导出都读它 | 确定性最好；多客户端一致；导出稳定 | 需要 Node/Java 运行时；交互式“重新布局”需回服务端 |
| B. 前端布局               | 浏览器 elkjs 计算，交互和前端导出使用该坐标；后端只存原始图                                                           | 前端实现简单；无额外运行时         | 导出依赖客户端；不同浏览器/版本可能不一致         |

当前前端是**只读交互**（不拖动节点改变位置），因此推荐 **A**：每次 revision 计算一次布局并缓存，前端只负责渲染与选择/缩放/复制等交互。这样“布局坐标”不是可编辑状态，而是 revision 的派生数据。

> **用户决策（2026-11-14）：采用 A + Node/elkjs。** 布局服务用 Node 运行固定版本的 `elkjs`；Java ELK 不再考虑。全栈统一 TypeScript，`layout.json` 的类型由 core 包共享。

#### F.5.3 增量/实时布局策略（ELK 的关键限制）

> **用户决策（2026-11-14）：实时更新节奏为“几秒内”**，不是 token 级流式。因此采用**服务端按 revision 布局 + 缓存**即可，不需要前端持续增量布局；仍需旧坐标 hints 与动画，避免节点跳动。

ELK 是**批处理布局引擎**，没有“只给新节点排队、其余节点不动”的简单开关。若每次 revision 全量重排，节点会跳动、实时更新体验差。因此需要一层增量布局策略：

1. **按 revision 批量**：软记录本身低频，前端不要对每个 token/每个 SSE 事件重排；以 300–800ms 防抖或按“结构性变化”合并；
2. **结构指纹**：只有节点/边集合、类型、层级约束变化时才重排；仅状态/文本变化不触发布局；
3. **保留旧位置**：把上一版坐标作为 ELK 的 interactive hints：
   - `cycleBreaking.strategy = INTERACTIVE`
   - `layering.strategy = INTERACTIVE`
   - `crossingMinimization.semiInteractive = true`
   - `separateConnectedComponents = false`
     ELK 只定义这些约束，**应用需要负责提供旧坐标并在必要时跑第二轮**；
4. **新节点就近放置**：新节点先靠近其前驱/后继的旧位置，再跑半交互布局；已有节点尽量保持；
5. **动画过渡**：React Flow 侧对位置变化做 transition；新增节点 enter 动画；删除节点 exit 动画；
6. **全量重排**：仅在用户显式“整理布局”、大规模结构变化或布局失败时执行；结果写回缓存；
7. **布局缓存**：按 revision/结构指纹缓存 `layout.json`；前端重连直接读缓存，不重复计算。

**秒级更新管线（确定）**

```text
Agent 动作 → 批量事件（可合并同一次动作的多条事件）→ revision++
  → 服务端布局 worker（固定版本 ELK，旧坐标 hints）
  → 写 layout.json 缓存 → SSE/WebSocket 通知
  → 前端 React Flow 应用新节点/新坐标（transition 动画）
```

- 布局预算：50–200 节点通常几十毫秒到数百毫秒；加上防抖与动画，用户感知在 1 秒左右，满足“几秒内”；
- 前端不需要为每次更新做流式增量布局；只在新 revision 到达时 diff 并平滑过渡；
- 若单次动作产生很多节点，可合并成一次 revision 的后端布局，避免多次跳动；
- “几秒内”不要求 WebSocket；SSE 足够。若未来需要双向/更低延迟，再换 WebSocket。

服务端布局方案（F.5.2 A）需要每次更新一次布局调用；用常驻 Node/Java worker + 缓存可把延迟控制在可接受范围。若更新频率很高，可退化为“前端 elkjs + 旧坐标 hints + 定期服务端固化布局”的混合模式，但导出仍以固化坐标为唯一来源。

### F.6 前端技术建议

> **用户决策：React + React Flow + Node/elkjs（全栈 TypeScript）。** G6 作为未选备选，仅保留对比记录。

前端需要同时满足：

- 任务总览（chain 为节点、refs 为边）；
- 多画布并排；
- 节点卡片富文本（状态头、类型图标、lines、refs chip）；
- 缩放、fit、全屏、筛选、搜索；
- 与导出共享布局坐标。

#### F.6.1 交互范围（用户决策：只读交互）

前端**不允许修改图**（不拖拽节点改变布局、不编辑节点内容），但需要以下交互：

| 类别                                           | 内容                                                                                                                                                                       |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **只读查看**                                   | 平移/缩放/fit/全屏；点击节点或边查看详情；展开/收起长 lines；hover 高亮；筛选（agent/type/status/summary）；文本搜索；minimap                                              |
| **转移交互**                                   | 在任务总览与画布之间、画布与画布之间转移焦点/选择；点击 communication ref 打开目标画布并定位到目标节点；从总览进入任务、从任务返回总览；窗格拖拽重排（只移动视图，不改图） |
| **复制粘贴（用户决策：节点内容，默认纯文本）** | 复制节点的 title + lines + refs 为**纯文本**；粘贴到聊天/笔记/其他工具；不提供子图/SVG/整画布复制，不提供“粘贴创建节点”                                                    |
| **标记（未来）**                               | **用户输入挂载到某个节点**：用户可以把说明/指令/备注挂到特定节点，而不是只能写在对话框里。该能力会引入用户侧写入面与权限/冲突问题，**暂时只记录想法，不展开设计**。        |

建议组合：

| 层        | 方案 A（推荐）                               | 方案 B                         |
| --------- | -------------------------------------------- | ------------------------------ |
| 画布/交互 | React Flow（自定义节点 + 事件 + panes）      | AntV G6 v5                     |
| 布局      | 服务端固定版本 ELK（见 F.5.2）               | 前端 elkjs / ELK 或 antv-dagre |
| 导出      | 服务端确定性 SVG 渲染器，输入同一份 ELK 坐标 | G6 导出/服务端 SVG             |
| 总览      | 第二个 React Flow / 轻量 SVG，chain→refs     | G6 combo/小图                  |

如果坚持“单库、无 React”，选 G6；如果追求节点卡片与交互的自由度、与 Strix 风格一致，选 React Flow + ELK。

#### F.6.2 三需求适配性评估

| 需求                 | React Flow + ELK（推荐）                                                                                             | G6 v5                                                                      | 结论                                                |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------- |
| **二次开发**         | React/TS 组件化；自定义节点/边、panes、事件、插件；ELK 选项丰富；ELK 为 EPL-2.0，链接使用可闭源，修改 ELK 本身需开源 | MIT；all-in-one；内置布局/交互/插件/主题；自定义节点受 canvas 模型约束     | 两者都强；React Flow 自由度更高，G6 上手更快        |
| **实时更新（秒级）** | 服务端按 revision 布局 + 旧坐标 hints + 防抖 + 动画即可满足；不需要流式增量布局                                      | 内置 `addData/updateNodeData`、enter/update 动画；但秒级场景下优势不再关键 | 秒级节奏下两者都够；React Flow + ELK 的布局质量更优 |
| **只读交互**         | 关闭 drag/connect 即可；DOM 节点便于点击、hover、选择、复制粘贴、右键菜单、跨窗格转移；minimap/controls 现成         | 交互可配置；canvas 上做文本复制、DOM 级菜单、无障碍不如 React Flow 自然    | React Flow 更合适                                   |
| **布局质量**         | ELK 分层/端口/正交/样条/交叉优化最强                                                                                 | dagre/antv-dagre 够用但弱于 ELK                                            | 选 ELK                                              |

**结论**：所选组合**能适配三个需求**，但“实时更新”不是开箱即用，必须实现 F.5.3 的增量布局层；如果团队希望实时更新的实现成本最低、且可接受布局质量折中，G6 是更省事的备选。对于“图质量 + 二次开发 + 只读富交互”优先的垂直 Agent，仍推荐 **React Flow + ELK + 服务端固定版本布局**。

#### F.6.3 全栈 TypeScript 架构（用户决策）

> **决策**：前端与后端全部使用 TypeScript；布局服务为 Node + elkjs；UI 采用 React + React Flow（待最终确认 UI 库）；不再有 Python 运行时。

推荐的 monorepo 结构：

```text
attackgraph/
  packages/
    core/       # 事件日志、投影、节点/状态本体、refs、规则、summary
    layout/     # elkjs 封装：固定版本、interactive hints、layout.json
    agent/      # Agent 运行时：单/多 Agent、工具、系统提示词、记录检查点
    sandbox/    # Docker/进程隔离、shell、浏览器等动作工具
    reports/    # 任务总结、漏洞报告、CSV/JSON 索引、SARIF（参考 Strix 结构）
    server/     # 本地 HTTP + SSE + 任务管理 + 全局漏洞索引（只服务 Web 客户端/CLI，不是 MCP）
    ui/         # React + React Flow + 任务控制台 + 只读交互
    cli/        # serve / task create / 初始配置文件读取
    shared/     # zod schema / TS 类型 / 常量
  runs/         # 每次任务的 run 目录与产出物
```

技术栈建议：

| 层           | 建议                                          | 说明                                    |
| ------------ | --------------------------------------------- | --------------------------------------- |
| 语言/运行时  | TypeScript + Node 22 LTS                      | 全栈同语言；类型共享                    |
| 包管理/构建  | pnpm workspaces + tsup/tsc                    | 多包 monorepo                           |
| Agent 运行时 | **`@openai/agents`（TS）**                    | 用户决策；参考 Strix 的 Agents SDK 用法 |
| 沙箱         | **自研 Docker（dockerode）**                  | 用户决策；渗透工具与命令执行隔离        |
| 布局         | `elkjs`（Node worker，固定版本）              | 见 F.5.2/F.5.3                          |
| UI           | **React 18+ + React Flow（`@xyflow/react`）** | 用户决策；自定义节点、只读交互          |
| 服务         | Fastify/Hono + SSE                            | 本地 UI 推送；不为外部宿主提供写入面    |
| 存储         | 追加式 JSONL + run 目录                       | 沿用事件日志；不引入任务生命周期元数据  |
| 校验         | zod                                           | MCP 移除后仍用于内部工具入参与事件校验  |
| 测试         | Vitest + Playwright                           | 单元/投影/黄金 SVG/布局哈希/UI e2e      |
| 代码质量     | Biome 或 ESLint + Prettier                    | 全栈统一                                |

Agent 运行时候选：

| 候选                             | 优势                                                                                                  | 局限                                                                   | 适配度             |
| -------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------ |
| **`@openai/agents`（TS）— 选定** | handoffs、agents-as-tools、guardrails、tracing；与 Strix 使用的 Agents SDK 思路最接近                 | 偏 OpenAI 原生；多 provider 需自定义 Model；TS 版部分能力滞后于 Python | **选定**           |
| **Mastra（备选）**               | TS 原生；supervisor/sub-agents、workflows、workspaces/sandbox、memory、evals、Studio；Apache-2.0 core | 框架较重；版本演进快；需要评估与自研图运行时的边界                     | 备选               |
| **Vercel AI SDK**                | 推理层成熟；React/Next 流式 UI 好；tool loop 简单                                                     | 不是完整多 agent 框架；无持久化/沙箱                                   | 中（可作底层）     |
| **LangGraph.js**                 | 显式状态机、checkpoint、human-in-the-loop、supervisor 模式                                            | 冗长；LangChain 生态绑定                                               | 中（复杂编排备选） |

**已选定 `@openai/agents`（TS）**：参考 Strix 的 agent loop、handoffs/agents-as-tools、guardrails/tracing 用法。图状态、记录检查点、阶段提示、布局、导出始终由 `attackgraph-*` 包拥有，不交给框架。模型 provider 通过统一 Model 接口，保持模型无关。

全栈 TS 的代价：

- 不能复用 Strix 的 Python 代码，只能参考其架构/UX；
- Python 版 AttackGraph 的行为（事件重放、规则、黄金 SVG）需要移植并补齐测试；
- Agent 框架版本迭代快，需要锁定版本与升级窗口；
- Node 单线程：布局/导出放进 worker/子进程，避免阻塞 agent loop。

#### F.6.4 节点挂载用户输入：延后是否会带来严重改动？

结论：**不会严重**，前提是现在预留三个 seam；真正的成本在 UX 与 Agent 中断语义，不在数据模型。

| 现在预留                                                                                             | 未来扩展                                                                      | 改动量                   |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------ |
| 事件日志保持“新字段可选、未知 op 跳过”                                                               | 新增 `node.annotation.add` / `user.input.attach` 事件；投影派生 `annotations` | 小，加法式               |
| Agent 的用户消息抽象为 `UserInput { text, nodeRef?, createdAt }`（当前只有全局聊天，`nodeRef` 为空） | UI 把 `nodeRef` 设为选中节点；运行时把该输入注入对应节点上下文                | 小，运行时已处理用户消息 |
| 节点详情面板预留 annotations 区域（先不渲染输入框）                                                  | 加入输入框、附件、审批/发送                                                   | 中，主要是 UI            |
| 本地 server 已有 SSE；预留一个受控的命令通道概念                                                     | 增加本地 POST `/api/annotations`，经 Agent 运行时串行写入                     | 中，需本地鉴权与并发语义 |

不建议现在做的原因：

- 它会引入**用户侧写入面**，需要定义权限、单写者、并发与 Agent 中断/排队语义；
- 目前前端是只读，先保持这个边界，等运行时与交互稳定后再加；
- 只要不把“节点模型封闭”或“服务端只读且无法扩展”写死，后续是加法式改动。

**用户决策（2026-11-14）**：认可上表 4 个 seam；节点挂载用户输入**更晚再做**（v1.0 稳定之后），本轮及近期不实现。

### F.7 分阶段路线（建议）

1. **设计冻结**：F.8 已完成决策汇总；
2. **TypeScript core**：参考 Python 版行为与设计稿，实现 `@attackgraph/core`（事件/投影/本体/refs/规则/summary），TS 自建黄金测试；不保留 Python 运行时；
3. **布局包**：`@attackgraph/layout` 封装固定版本 elkjs（Node worker）、旧坐标 hints、`layout.json` 缓存；
4. **后端与任务骨架**：`serve` 启动本地后端、Task registry、CLI `task create`（交互式 + 初始配置文件）、Web 客户端接口；
5. **单 Agent 运行时**：`@openai/agents`（TS）参考 Strix 实现；默认单 Agent；软记录检查点；系统提示词内置绘图纪律；任务总结软提示；
6. **自研沙箱**：Docker（dockerode）+ shell/浏览器工具；与 Agent 运行时解耦；
7. **多 Agent（可选）**：CLI 任务配置中显式开启；root/worker 任务画布；communication refs；汇总结算；
8. **产出物**：任务总结、漏洞报告、CSV/JSON 索引、coverage（可选）、SARIF（可选）；参考 Strix 结构与字段，独立实现；
9. **前端**：任务控制台 + React + React Flow（只读交互：查看/转移/节点内容复制）+ 画布总览 + 缩放/筛选；
10. **服务重启语义**：运行中任务标记 `paused`（`pause_reason=restart`）；已完成任务只读保留；UI 展示暂停原因；
11. **确定性导出**：TypeScript SVG/Markdown 渲染器，复用同一份 `layout.json`，黄金测试；
12. **内容质量（C 域）**：在运行时与提示词稳定后，再处理类型/状态/粒度/边 relation；
13. **未来**：节点挂载用户输入（更晚；按 F.6.4 预留 seam）。

> **不做**：MCP / stdio 桥 / 外部 HTTP 查询面 / Python 运行时 / 独立 daemon 作为主路径。

### F.8 决策汇总（设计冻结）

已确认（本记录）：

- 定位：**垂直渗透 Agent**，不追求通用；
- 运行形态：**CLI 启动/维护常驻服务；任务管理全部由 UI 接管**；CLI 只在任务启动时用交互式流程确定初始配置；
- 配置文件：**YAML**，放在**工作目录**；优先级 **CLI 交互值 > 任务 YAML > profile > 全局默认**；
- **profile 不允许内联在任务文件**；profile 定义在全局配置 `~/.config/attackgraph/config.yaml`；
- UI 任务管理：支持从已有配置/已有任务配置新建；支持删除任务，删除时同时移除 run 目录与全局漏洞索引条目；
- 运行模式：**默认单 Agent；多 Agent 在任务配置中显式开启**；
- 任务状态：**`pending / running / paused / completed / cancelled`**；删除 `interrupted` 与 `failed`：
  - 重启中断 → `paused` + `pause_reason=restart`；
  - 失败 → `completed` + `outcome=error`（带错误摘要）；
- 记录方式：**软提醒**，先判断是否记录，再决定内容；不为每次工具调用建节点；
- MCP：**不保留**；
- 图的任务元数据：**不引入**；服务层 Task 字段：`id/name/target/mode/model/status/created_at/config/run_dir`；
- 前端交互：**只读交互**；复制粘贴 = **节点内容纯文本**；转移交互 = 总览/画布间切换焦点与定位；
- 节点挂载用户输入：**更晚再做**；4 个 seam 已认可；
- 实时更新节奏：**秒级**；服务端按 revision 布局 + 缓存 + SSE；
- 布局：**Node + elkjs**，固定版本；单一布局源（F.5.2 A）；
- 全栈：**TypeScript**；**重写** Python 版；**不保留** Python 运行时/黄金生成器；
- Agent 运行时：**`@openai/agents`（TS）**，参考 Strix 实现；
- 前端：**React + React Flow**；
- 沙箱：**自研 Docker（dockerode）**；
- 并发/预算：写在任务配置里；**每任务上限 + 全局总上限**（`limits.max_concurrent_tasks/max_total_agents/max_total_sandboxes`）；可用 profile；
- 产出物：任务总结 + 漏洞报告列表；**字段不裁剪**；**CSV/SARIF 首期就做**；参考 Strix（Apache-2.0）结构，独立实现；
- 版权：项目级 `THIRD_PARTY_NOTICES.md`。

实现细节（按默认执行，不阻塞）：

1. 任务 YAML 默认文件名：工作目录下 `attackgraph-task.yaml`（可被 CLI 参数覆盖）；
2. 全局配置/profile：`~/.config/attackgraph/config.yaml`；
3. 删除任务即删除 run 目录与索引条目；不提供“保留快照”的部分删除。

> 设计决策已冻结，可进入实现拆分。

### F.9 参考资料

- ELK Layered 算法与选项：<https://eclipse.dev/elk/reference/algorithms/org-eclipse-elk-layered.html>
- ELK edge routing：<https://eclipse.dev/elk/reference/groups/org-eclipse-elk-layered-edgeRouting.html>
- elkjs README：<https://github.com/kieler/elkjs>
- elkjs 许可（EPL-2.0）：<https://github.com/kieler/elkjs/blob/master/LICENSE.md>
- Graphviz：<https://graphviz.org/>
- Graphviz 许可说明（EPL）：<https://graphviz.org/license/>
- dagre：<https://github.com/dagrejs/dagre>
- d3-dag：<https://github.com/erikbrinkman/d3-dag>
- MSAGL：<https://github.com/microsoft/automatic-graph-layout>
- AntV G6：<https://g6.antv.antgroup.com/>
- G6 布局总览：<https://g6.antv.antgroup.com/manual/layout/overview>
- React Flow + elkjs 示例：<https://reactflow.dev/examples/layout/elkjs-multiple-handles>
- React Flow 自动布局 cookbook：<https://stately.ai/docs/packages/graph/react-flow-elk-pipeline>
- Cytoscape.js：<https://js.cytoscape.org/>
- Strix（参考实现）：<https://github.com/usestrix/strix>
- OpenAI Agents SDK (JS/TS)：<https://github.com/openai/openai-agents-js>
- OpenAI Agents 编排/handoffs 文档：<https://developers.openai.com/api/docs/guides/agents/orchestration>
- Mastra（TypeScript Agent 框架）：<https://mastra.ai/ai-agent-framework>
- Vercel AI SDK：<https://ai-sdk.dev/>
- LangGraph.js：<https://github.com/langchain-ai/langgraphjs>

---

**文档结束。**
