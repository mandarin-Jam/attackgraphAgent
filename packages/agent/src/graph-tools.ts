import { type NewEventInput, nextNodeId, planSummary, SUMMARY_STATUSES } from "@attackgraph/core";
import {
  AttackgraphError,
  ChainNameSchema,
  CommunicationKindSchema,
  EdgeAddSchema,
  type GraphProjection,
  type NodeContext,
  LinesSchema,
  NodeAddInputSchema,
  NodeIdSchema,
  NodeStatusSchema,
  RefsSchema,
  TitleSchema,
} from "@attackgraph/shared";
import { type FunctionTool, type ToolInputParameters, tool } from "@openai/agents";
import { z } from "zod";

/** Append result exposed by the runtime; mirrors `AppendResult`. */
export interface GraphAppendOutcome {
  revision: number;
  duplicates?: number;
}

/** Narrow port so tools do not depend on the server package. */
export interface GraphToolStore {
  readonly chain: string;
  readonly agent: string;
  projection: () => GraphProjection;
  append: (inputs: readonly NewEventInput[]) => Promise<GraphAppendOutcome>;
  /** Chat message currently producing graph work, for node → chat navigation. */
  currentMessage?: () => Promise<NodeContext | undefined>;
}

const ClientEventIdSchema = z.string().min(1).max(190);

/** Operator annotations own the `U*` id space; the Agent must never claim or edit them. */

const ChainArgSchema = ChainNameSchema.optional();
const AgentArgSchema = z.string().min(1).max(200).optional();

const GraphAddInputSchema = z.strictObject({
  chain: ChainArgSchema,
  nodes: z.array(NodeAddInputSchema).max(64).optional(),
  edges: z.array(EdgeAddSchema).max(128).optional(),
  agent: AgentArgSchema,
  client_event_id: ClientEventIdSchema.optional(),
});

const GraphUpdateInputSchema = z.strictObject({
  chain: ChainArgSchema,
  id: NodeIdSchema,
  status: NodeStatusSchema,
  agent: AgentArgSchema,
  client_event_id: ClientEventIdSchema.optional(),
});

const GraphSummaryInputSchema = z.strictObject({
  chain: ChainArgSchema,
  title: TitleSchema,
  lines: LinesSchema.optional(),
  status: z.enum(SUMMARY_STATUSES).optional(),
  node_ids: z.array(NodeIdSchema).max(256).optional(),
  agent: AgentArgSchema,
  client_event_id: ClientEventIdSchema.optional(),
});

const GraphLinkInputSchema = z.strictObject({
  chain: ChainArgSchema,
  title: TitleSchema,
  lines: LinesSchema.optional(),
  status: NodeStatusSchema.optional(),
  refs: RefsSchema.min(1),
  /** request/inform stay in the main chain; reply anchors to the interrupted node. */
  communicationKind: CommunicationKindSchema.optional(),
  /** 旁路挂载点：通信节点排在接收方最新推理节点之后。 */
  after: NodeIdSchema.optional(),
  /** 从该推理节点连一条边到通信节点，让通信节点留在链上可见。 */
  connectFrom: NodeIdSchema.optional(),
  agent: AgentArgSchema,
  client_event_id: ClientEventIdSchema.optional(),
});

const GraphObserveInputSchema = z.strictObject({
  chain: ChainArgSchema,
  kind: z.string().min(1).max(100),
  summary: z.string().min(1).max(4096),
  agent: AgentArgSchema,
  client_event_id: ClientEventIdSchema.optional(),
});

const GraphStatusInputSchema = z.strictObject({
  chain: ChainArgSchema,
});

export interface NodeRef {
  id: string;
  title: string;
  type: string;
  status: string;
  lines: string[];
}

export interface GraphStatus {
  chain: string;
  revision: number;
  counts: {
    nodes: number;
    edges: number;
    running: number;
    suspended: number;
    milestones: number;
  };
  running: NodeRef[];
  suspended: NodeRef[];
  isolated: NodeRef[];
  milestones: NodeRef[];
  refs: Array<{ id: string; refs: string[] }>;
  recent: NodeRef[];
  hints: string[];
}

function toNodeRef(node: GraphProjection["nodes"][number]): NodeRef {
  return {
    id: node.id,
    title: node.title,
    type: node.type,
    status: node.status,
    lines: [...node.lines],
  };
}

/** AGT-4 will reuse this compact context; keep it deterministic. */
export function graphStatus(projection: GraphProjection): GraphStatus {
  const visible = projection.nodes.filter((node) => !node.archived);
  const degree = new Map<string, number>();
  const visibleIds = new Set(visible.map((node) => node.id));
  for (const edge of projection.edges) {
    if (!visibleIds.has(edge.from) || !visibleIds.has(edge.to)) continue;
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
  }

  const running = visible.filter((node) => node.status === "running").map(toNodeRef);
  const suspended = visible.filter((node) => node.status === "suspended").map(toNodeRef);
  const isolated = visible.filter((node) => (degree.get(node.id) ?? 0) === 0).map(toNodeRef);
  const milestones = visible.filter((node) => node.type === "milestone").map(toNodeRef);
  const refs = visible
    .filter((node) => node.refs.length > 0)
    .map((node) => ({ id: node.id, refs: [...node.refs] }));

  const hints: string[] = [];
  if (running.length > 0) {
    hints.push(`有 ${running.length} 个 running 节点未收尾，完成或放弃后请 graph_update 更新状态`);
  }
  if (suspended.length > 0) {
    hints.push(`有 ${suspended.length} 个 suspended 节点；处理完打断后恢复为 running 或收尾`);
  }
  if (isolated.length >= 2) {
    hints.push(`有 ${isolated.length} 个节点没有连线，检查是否需要补因果/时序边`);
  }
  if (visible.length >= 2 && projection.edges.length === 0) {
    hints.push("当前节点完全没有边关系：graph_add 必须在 edges 中显式写出因果/证据边；after 只排时间，不生成边");
  }
  if (projection.edges.length > 0 && projection.edges.every((edge) => {
    const outgoing = projection.edges.filter((item) => item.from === edge.from).length;
    const incoming = projection.edges.filter((item) => item.to === edge.to).length;
    return outgoing <= 1 && incoming <= 1;
  })) {
    hints.push("当前边形成单链；如果最近出现多个并行假设、验证方向或可独立推进的分支，请用多个同源 edges 构建 DAG 分叉；单链不是默认结构");
  }
  if (visible.length > 0 && running.length === 0 && milestones.length === 0) {
    hints.push(
      "当前没有 running 节点；只有确实开始新的执行步骤时再建，回答操作者或只读思考时不要为此新建节点",
    );
  }
  if (visible.length >= 4 && milestones.length === 0) {
    hints.push(
      "任务尚无里程碑总结；仅当目标已达成或明确失败时调用 graph_summary（未达成一律 partial）",
    );
  }
  const openGoals = visible.filter(
    (node) => (node.type === "intent" || node.type === "suspicion") && node.status === "running",
  );
  if (openGoals.length > 0 && milestones.length > 0) {
    hints.push(
      `仍有未收尾的目标节点（${openGoals.map((node) => node.id).join("、")}）；未达成时不要用 success 里程碑宣布完成，改用 partial 并保留 running`,
    );
  }

  return {
    chain: projection.chain,
    revision: projection.revision,
    counts: {
      nodes: visible.length,
      edges: projection.edges.length,
      running: running.length,
      suspended: suspended.length,
      milestones: milestones.length,
    },
    running,
    suspended,
    isolated,
    milestones,
    refs,
    recent: visible.slice(-5).map(toNodeRef),
    hints,
  };
}

/** Derive per-event idempotency keys so an atomic batch can be retried safely. */
export function deriveClientEventIds(base: string, count: number): string[] {
  if (count === 0) return [];
  return Array.from({ length: count }, (_value, index) =>
    index === 0 ? base : `${base}#${index + 1}`,
  );
}

export interface AddResult {
  revision: number;
  ids: string[];
  duplicates: number;
}

export interface UpdateResult {
  revision: number;
  changed: boolean;
  duplicates: number;
}

export interface SummaryResult {
  revision: number;
  summary_id: string;
  node_ids: string[];
  duplicates: number;
}

export interface LinkResult {
  revision: number;
  id: string;
  duplicates: number;
}

export interface ObserveResult {
  revision: number;
  detections: string[];
  duplicates: number;
}

/**
 * AGT-3: graph tools over a narrow append/projection port. Tools never touch
 * the service internals; they validate input and submit one atomic batch.
 */
export class GraphToolService {
  constructor(private readonly store: GraphToolStore) {}

  private assertChain(chain: string | undefined): void {
    if (chain !== undefined && chain !== this.store.chain) {
      throw new AttackgraphError("VALIDATION_ERROR", "chain does not match this task", {
        expected: this.store.chain,
        actual: chain,
      });
    }
  }

  private stamp(events: NewEventInput[], clientEventId: string | undefined): NewEventInput[] {
    if (clientEventId === undefined) return events;
    const ids = deriveClientEventIds(clientEventId, events.length);
    return events.map((event, index) => ({ ...event, client_event_id: ids[index] }));
  }

  private async append(
    events: NewEventInput[],
    clientEventId: string | undefined,
  ): Promise<GraphAppendOutcome> {
    return this.store.append(this.stamp(events, clientEventId));
  }

  private async nodeContext(): Promise<{ context?: NodeContext }> {
    try {
      const context = await this.store.currentMessage?.();
      return context === undefined ? {} : { context };
    } catch {
      return {};
    }
  }

  /** Keep one semantic focus per chain: new running nodes suspend the old one. */
  private suspendOtherRunning(
    projection: GraphProjection,
    keep: ReadonlySet<string>,
    agent: string,
  ): NewEventInput[] {
    return projection.nodes
      .filter((node) => node.archived !== true && node.status === "running" && !keep.has(node.id))
      .map((node) => ({
        op: "node.update" as const,
        data: { id: node.id, status: "suspended" as const },
        agent,
      }));
  }

  async add(input: z.input<typeof GraphAddInputSchema>): Promise<AddResult> {
    input = GraphAddInputSchema.parse(input);
    this.assertChain(input.chain);
    const projection = this.store.projection();
    const used = new Set(projection.nodes.map((node) => node.id));
    const events: NewEventInput[] = [];
    const ids: string[] = [];
    const newRunning = new Set<string>();
    const agent = input.agent ?? this.store.agent;
    const binding = await this.nodeContext();

    for (const node of input.nodes ?? []) {
      const id = nextNodeId(used, node.type);
      if (used.has(id)) {
        throw new AttackgraphError("VALIDATION_ERROR", `duplicate node id: ${id}`, { id });
      }
      used.add(id);
      ids.push(id);
      if (node.status === "running") newRunning.add(id);
      events.push({ op: "node.add", data: { ...node, ...binding, id }, agent });
    }
    if (newRunning.size > 1) {
      throw new AttackgraphError("VALIDATION_ERROR", "同一批次只能创建一个 running 节点", {
        ids: [...newRunning],
      });
    }
    events.unshift(...this.suspendOtherRunning(projection, newRunning, agent));
    for (const edge of input.edges ?? []) {
      events.push({ op: "edge.add", data: edge, agent });
    }

    const outcome = await this.append(events, input.client_event_id);
    return { revision: outcome.revision, ids, duplicates: outcome.duplicates ?? 0 };
  }

  async update(input: z.input<typeof GraphUpdateInputSchema>): Promise<UpdateResult> {
    input = GraphUpdateInputSchema.parse(input);
    this.assertChain(input.chain);
    const projection = this.store.projection();
    if (!projection.nodes.some((node) => node.id === input.id)) {
      throw new AttackgraphError("VALIDATION_ERROR", `unknown node: ${input.id}`, {
        id: input.id,
      });
    }
    const data = { id: input.id, status: input.status };
    const agent = input.agent ?? this.store.agent;
    const events: NewEventInput[] =
      input.status === "running"
        ? [
            ...this.suspendOtherRunning(projection, new Set([input.id]), agent),
            { op: "node.update", data, agent },
          ]
        : [{ op: "node.update", data, agent }];
    const outcome = await this.append(events, input.client_event_id);
    return {
      revision: outcome.revision,
      changed: (outcome.duplicates ?? 0) === 0,
      duplicates: outcome.duplicates ?? 0,
    };
  }

  async summary(input: z.input<typeof GraphSummaryInputSchema>): Promise<SummaryResult> {
    input = GraphSummaryInputSchema.parse(input);
    this.assertChain(input.chain);
    const plan = planSummary({
      projection: this.store.projection(),
      title: input.title,
      ...(input.lines === undefined ? {} : { lines: input.lines }),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.node_ids === undefined ? {} : { nodeIds: input.node_ids }),
    });
    const agent = input.agent ?? this.store.agent;
    const binding = await this.nodeContext();
    const events: NewEventInput[] = plan.events.map((event) => {
      if (event.op !== "node.add") {
        return { ...event, agent } as NewEventInput;
      }
      return {
        op: "node.add",
        data: { ...(event.data as Record<string, unknown>), ...binding },
        agent,
      } as NewEventInput;
    });
    const outcome = await this.append(events, input.client_event_id);
    return {
      revision: outcome.revision,
      summary_id: plan.summaryId,
      node_ids: plan.targetNodeIds,
      duplicates: outcome.duplicates ?? 0,
    };
  }

  async link(input: z.input<typeof GraphLinkInputSchema>): Promise<LinkResult> {
    input = GraphLinkInputSchema.parse(input);
    this.assertChain(input.chain);
    const projection = this.store.projection();
    const id = nextNodeId(new Set(projection.nodes.map((node) => node.id)), "communication");
    const status = input.status ?? "success";
    const agent = input.agent ?? this.store.agent;
    const events: NewEventInput[] = [
      ...(status === "running" ? this.suspendOtherRunning(projection, new Set([id]), agent) : []),
      {
        op: "node.add",
        data: {
          id,
          type: "communication",
          status,
          title: input.title,
          lines: input.lines ?? [],
          refs: input.refs,
          ...(input.communicationKind === undefined
            ? {}
            : { communicationKind: input.communicationKind }),
          ...(input.after === undefined ? {} : { after: input.after }),
        },
        agent,
      },
    ];
    if (input.connectFrom !== undefined) {
      events.push({
        op: "edge.add",
        data: { from: input.connectFrom, to: id, kind: status },
        agent,
      });
    }
    const outcome = await this.append(events, input.client_event_id);
    return { revision: outcome.revision, id, duplicates: outcome.duplicates ?? 0 };
  }

  async observe(input: z.input<typeof GraphObserveInputSchema>): Promise<ObserveResult> {
    input = GraphObserveInputSchema.parse(input);
    this.assertChain(input.chain);
    const outcome = await this.append(
      [
        {
          op: "observe",
          data: { kind: input.kind, summary: input.summary },
          agent: input.agent ?? this.store.agent,
        },
      ],
      input.client_event_id,
    );
    return {
      revision: outcome.revision,
      detections: [],
      duplicates: outcome.duplicates ?? 0,
    };
  }

  status(input: z.input<typeof GraphStatusInputSchema> = {}): GraphStatus {
    input = GraphStatusInputSchema.parse(input);
    this.assertChain(input.chain);
    return graphStatus(this.store.projection());
  }

  tools(): Array<FunctionTool<unknown, ToolInputParameters, unknown>> {
    const json = (value: unknown): string => JSON.stringify(value);

    return [
      tool({
        name: "graph_add",
        description:
          "新建语义单元（新疑点/新验证目标/新结论/改变攻击状态的动作），并由你根据任务语义显式决定这些节点之间以及它们与已有节点之间的有向边。每个节点的 type、title、lines、refs 都是不变量，创建后只允许改 status；任何结论、状态变化或新结果都必须建新节点，不能用 graph_update 改标题。不要只填 after 而不填 edges：after 只排时间顺序，不会建立可见边；只要存在因果/证据关系，必须在 edges 中写出 from/to。开始新步骤时建 running 节点，工具返回后立即用 graph_update 更新状态或 graph_add 记录结论；禁止把进行中的工作直接写成 success。title 是画布上唯一可见的文本，写成一句话结论；细节放 lines。节点编号由服务端分配并在返回的 ids 中给出（按数组顺序），edges 必须引用这些返回的编号，不要自己编造或猜测 id。需要从多个已有节点汇聚或分成多个并行分支时，请在 edges 中显式写多条有向边。",
        parameters: GraphAddInputSchema,
        execute: async (input) => json(await this.add(input)),
      }),
      tool({
        name: "graph_update",
        description:
          "只更新已有节点的 status（开始/暂停/恢复/收尾）；type、title、lines、refs 均不可修改。新结论、新结果或攻击状态变化必须用 graph_add 新建对应类型的节点并连边；不要用它改标题或追加内容。",
        parameters: GraphUpdateInputSchema,
        execute: async (input) => json(await this.update(input)),
      }),
      tool({
        name: "graph_summary",
        description:
          "收尾/阶段总结：原子创建 milestone 节点并连到最新推理节点。先按完成判定核对目标：目标全部达成才用 success；明确不可达用 fail；只完成一部分（含数量未达标、条件受限）用 partial 并保留 running 的 intent。不要传 node_ids，除非确实需要指向特定节点。",
        parameters: GraphSummaryInputSchema,
        execute: async (input) => json(await this.summary(input)),
      }),
      tool({
        name: "graph_link",
        description:
          "创建 communication 节点并写跨任务/agent 引用；refs 元素为 chain 或 chain/node。",
        parameters: GraphLinkInputSchema,
        execute: async (input) => json(await this.link(input)),
      }),
      tool({
        name: "graph_observe",
        description: "记录低层观察摘要（工具输出、响应差异等），供显著性规则匹配。",
        parameters: GraphObserveInputSchema,
        execute: async (input) => json(await this.observe(input)),
      }),
      tool({
        name: "graph_status",
        description: "读取任务图上下文：running、孤立节点、已有总结、refs、最近节点与 hints。",
        parameters: GraphStatusInputSchema,
        execute: async (input) => json(this.status(input)),
      }),
    ];
  }
}

export function createGraphTools(store: GraphToolStore): FunctionTool[] {
  return new GraphToolService(store).tools();
}
