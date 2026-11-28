import { type NewEventInput, nextNodeId, planSummary, SUMMARY_STATUSES } from "@attackgraph/core";
import {
  AttackgraphError,
  ChainNameSchema,
  EdgeAddSchema,
  type GraphProjection,
  LinesSchema,
  NodeAddSchema,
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
}

const ClientEventIdSchema = z.string().min(1).max(190);

/** Operator annotations own the `U*` id space; the Agent must never claim or edit them. */
const USER_NODE_ID_PATTERN = /^U\d+$/;

const ChainArgSchema = ChainNameSchema.optional();
const AgentArgSchema = z.string().min(1).max(200).optional();

const GraphAddInputSchema = z.strictObject({
  chain: ChainArgSchema,
  nodes: z.array(NodeAddSchema).max(64).optional(),
  edges: z.array(EdgeAddSchema).max(128).optional(),
  agent: AgentArgSchema,
  client_event_id: ClientEventIdSchema.optional(),
});

const GraphUpdateInputSchema = z.strictObject({
  chain: ChainArgSchema,
  id: NodeIdSchema,
  status: NodeStatusSchema.optional(),
  title: TitleSchema.optional(),
  lines: LinesSchema.optional(),
  refs: RefsSchema.optional(),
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

/** Operator annotation promoted into the per-call reasoning context. */
export interface OperatorNoteContext {
  id: string;
  lines: string[];
  anchor: NodeRef;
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
  operatorNotes: OperatorNoteContext[];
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
    .filter((node) => node.refs.length > 0 && node.type !== "note")
    .map((node) => ({ id: node.id, refs: [...node.refs] }));

  // Operator notes are chain-local directives. A note whose bound node is gone
  // (archived) is skipped entirely rather than injected without context.
  const visibleById = new Map(visible.map((node) => [node.id, node]));
  const operatorNotes: OperatorNoteContext[] = [];
  for (const node of visible) {
    if (node.type !== "note" || node.lines.length === 0) continue;
    const anchor = node.anchor === undefined ? undefined : visibleById.get(node.anchor);
    if (anchor === undefined) continue;
    operatorNotes.push({
      id: node.id,
      lines: [...node.lines],
      anchor: toNodeRef(anchor),
    });
  }

  const hints: string[] = [];
  if (running.length > 0) {
    hints.push(`有 ${running.length} 个 running 节点未收尾，完成或放弃后请 graph_update`);
  }
  if (suspended.length > 0) {
    hints.push(`有 ${suspended.length} 个 suspended 节点；处理完打断后恢复为 running 或收尾`);
  }
  if (isolated.length >= 2) {
    hints.push(`有 ${isolated.length} 个节点没有连线，检查是否需要补因果/时序边`);
  }
  if (visible.length > 0 && running.length === 0 && milestones.length === 0) {
    hints.push("当前没有 running 节点；若仍在推理或执行，请先创建或恢复 running 节点");
  }
  if (visible.length >= 4 && milestones.length === 0) {
    hints.push("任务尚无里程碑总结；结果明确时调用 graph_summary");
  }
  const userNodes = visible.filter((node) => node.type === "note");
  if (userNodes.length > 0) {
    hints.push(
      `有 ${userNodes.length} 个操作者注释节点（U*），已注入推理上下文；只读，不要 graph_update`,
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
    operatorNotes,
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

  /** Keep one semantic focus per chain: new running nodes suspend the old one. */
  private suspendOtherRunning(
    projection: GraphProjection,
    keep: ReadonlySet<string>,
    agent: string,
  ): NewEventInput[] {
    return projection.nodes
      .filter(
        (node) =>
          node.archived !== true &&
          node.type !== "note" &&
          node.status === "running" &&
          !keep.has(node.id),
      )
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

    for (const node of input.nodes ?? []) {
      const id = node.id ?? nextNodeId(used);
      if (USER_NODE_ID_PATTERN.test(id)) {
        throw new AttackgraphError("VALIDATION_ERROR", "U* 节点编号保留给用户注释", { id });
      }
      if (used.has(id)) {
        throw new AttackgraphError("VALIDATION_ERROR", `duplicate node id: ${id}`, { id });
      }
      used.add(id);
      ids.push(id);
      if (node.status === "running") newRunning.add(id);
      events.push({ op: "node.add", data: { ...node, id }, agent });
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
    const existing = this.store.projection().nodes.find((node) => node.id === input.id);
    if (existing?.type === "note") {
      throw new AttackgraphError("VALIDATION_ERROR", "用户注释节点只能由用户修改", {
        id: input.id,
      });
    }
    if (input.refs !== undefined && input.refs.length > 0 && existing?.type !== "communication") {
      throw new AttackgraphError("VALIDATION_ERROR", "refs 只能写在 communication 节点", {
        id: input.id,
      });
    }
    const data = {
      id: input.id,
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.lines === undefined ? {} : { lines: input.lines }),
      ...(input.refs === undefined ? {} : { refs: input.refs }),
    };
    const agent = input.agent ?? this.store.agent;
    const events: NewEventInput[] =
      input.status === "running"
        ? [
            ...this.suspendOtherRunning(
              this.store.projection(),
              new Set([input.id]),
              agent,
            ),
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
    const events = plan.events.map((event) => ({ ...event, agent }));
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
    const id = nextNodeId(new Set(projection.nodes.map((node) => node.id)));
    const status = input.status ?? "success";
    const agent = input.agent ?? this.store.agent;
    const events: NewEventInput[] = [
      ...(status === "running"
        ? this.suspendOtherRunning(projection, new Set([id]), agent)
        : []),
      {
        op: "node.add",
        data: {
          id,
          type: "communication",
          status,
          title: input.title,
          lines: input.lines ?? [],
          refs: input.refs,
        },
        agent,
      },
    ];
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
          "记录动作/探索/疑点/证据节点与推理链边。开始步骤时先创建 running 节点，完成后再用 graph_update 收尾；禁止把进行中的工作直接写成 success。",
        parameters: GraphAddInputSchema,
        execute: async (input) => json(await this.add(input)),
      }),
      tool({
        name: "graph_update",
        description:
          "工具返回后立即推进节点状态、标题、lines 或 refs。类型不可修改；必须用于收尾 running 节点。",
        parameters: GraphUpdateInputSchema,
        execute: async (input) => json(await this.update(input)),
      }),
      tool({
        name: "graph_summary",
        description:
          "任务收尾：原子创建里程碑总结节点，并把任务前沿（或 node_ids 指定节点）连到总结。",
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
