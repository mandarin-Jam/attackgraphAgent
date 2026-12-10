import type { GraphProjection } from "@attackgraph/shared";
import type { CallModelInputFilter, ModelInputData } from "@openai/agents";
import { type GraphStatus, graphStatus } from "./graph-tools.js";

export type CheckpointTrigger = "after_tool" | "phase_switch" | "before_finish";

export interface ContextOptions {
  /** Maximum recent nodes to include (default 5). */
  maxRecent?: number;
  /** Hard character budget for the injected block (default 4000). */
  maxChars?: number;
  /** Maximum characters per node title (default 80). */
  maxTitleChars?: number;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function nodeLine(
  node: { id: string; title: string; type: string },
  maxTitleChars: number,
): string {
  return `- ${node.id} | ${clip(node.title, maxTitleChars)}`;
}

/**
 * AGT-4: compact graph context injected before each model call. The format is
 * deterministic and bounded so it cannot crowd out the conversation.
 */
export function formatGraphContext(status: GraphStatus, options: ContextOptions = {}): string {
  const maxRecent = options.maxRecent ?? 5;
  const maxChars = options.maxChars ?? 4000;
  const maxTitleChars = options.maxTitleChars ?? 80;

  const lines: string[] = [
    "## 当前图上下文（自动注入）",
    `- chain: ${status.chain} | revision: ${status.revision}`,
    `- 节点: ${status.counts.nodes} | 边: ${status.counts.edges} | running: ${status.counts.running} | suspended: ${status.counts.suspended} | milestone: ${status.counts.milestones}`,
  ];

  if (status.running.length > 0) {
    lines.push("### 当前 running 节点");
    for (const node of status.running) lines.push(nodeLine(node, maxTitleChars));
  }
  if (status.suspended.length > 0) {
    lines.push("### 被挂起的 suspended 节点");
    for (const node of status.suspended) lines.push(nodeLine(node, maxTitleChars));
  }
  if (status.isolated.length > 0) {
    lines.push("### 无连线节点");
    for (const node of status.isolated.slice(0, maxRecent)) {
      lines.push(nodeLine(node, maxTitleChars));
    }
  }
  if (status.milestones.length > 0) {
    lines.push("### 已有里程碑/总结");
    for (const node of status.milestones) lines.push(nodeLine(node, maxTitleChars));
  }
  if (status.refs.length > 0) {
    lines.push("### 跨 chain 引用");
    for (const entry of status.refs) {
      lines.push(`- ${entry.id} → ${entry.refs.join(", ")}`);
    }
  }
  if (status.recent.length > 0) {
    lines.push(`### 最近节点（最多 ${maxRecent} 个）`);
    for (const node of status.recent.slice(-maxRecent)) {
      lines.push(nodeLine(node, maxTitleChars));
    }
  }
  if (status.hints.length > 0) {
    lines.push("### 提示");
    for (const hint of status.hints) lines.push(`- ${hint}`);
  }

  const text = lines.join("\n");
  return text.length <= maxChars ? text : `${clip(text, maxChars - 1)}\n（上下文已截断）`;
}

/** Soft recording checkpoint; never blocks and never auto-creates nodes. */
export function buildCheckpoint(
  status: GraphStatus,
  trigger: CheckpointTrigger = "after_tool",
): string {
  if (trigger === "before_finish" || trigger === "phase_switch") {
    const problems: string[] = [];
    if (status.counts.milestones === 0) problems.push("尚无里程碑总结");
    if (status.counts.running > 0) problems.push(`${status.counts.running} 个 running 节点未收尾`);
    if (status.counts.suspended > 0) {
      problems.push(`${status.counts.suspended} 个 suspended 节点未恢复或收尾`);
    }
    if (status.isolated.length >= 2) problems.push(`${status.isolated.length} 个节点无连线`);

    return `## 阶段检查点（软提醒）
只有在切换阶段、交接或结束任务时才需要看这一段：里程碑是否已生成、残留 running/suspended 是否收尾、孤立节点是否需要补边。
${problems.length === 0 ? "当前未发现问题；若结果已明确，用 graph_summary 收尾。" : `当前发现：${problems.join("；")}。请据实补齐，或说明为何保留。`}
这一步不会阻塞，也不是每轮的义务；不要用编造内容通过检查。`;
  }

  const problems: string[] = [];
  if (status.counts.suspended > 0) {
    problems.push(`${status.counts.suspended} 个 suspended 节点未恢复或收尾`);
  }
  if (status.isolated.length >= 2) {
    problems.push(`${status.isolated.length} 个节点无连线（孤立节点，需补因果/时序边）`);
  }

  const actions =
    status.counts.running > 0
      ? "有 running 节点：本轮有新结论就 graph_update 收尾，没有就保持不变。"
      : "没有 running 节点：本轮真要开始新步骤时再 graph_add；只是回答操作者或做只读思考时不要建节点。";

  return `## 图维护提醒（按判定树执行，不是义务）
1. 先看上图状态，再问自己：这一轮是否产生了新的已验证结论、攻击状态变化或新疑点？
2. 有 → 按判定树选择 graph_update（同一语义收尾）或 graph_add（新语义单元 + 连边）。
3. 没有 → 本轮不调用任何图工具。不要为了"显得在工作"而新建或改写节点，也不要为了维持 running 而空转。
${actions}
${problems.length === 0 ? "图健康检查：通过。" : `图健康检查：**发现问题** —— ${problems.join("；")}。`}
不得记录未发生或未验证的内容。`;
}

/**
 * A call that ran this many tools without touching the graph is asked to record
 * before continuing: the canvas otherwise shows only the final result.
 */
export const GRAPH_RECORD_AFTER_TOOLS = 3;

/**
 * Reminder appended when the agent worked without recording. It is a request,
 * not an auto-created node: the model still owns the content.
 */
export const GRAPH_RECORD_REMINDER = `## 图维护提醒（本回合缺少记录）
本轮你已执行了多次工具调用，但图上没有新增或更新的节点。攻击图必须能看出推理过程，而不只是结果：
1. 若已有 running 节点：用 graph_update 收尾（status + title），并用 append_lines 记一条关键进展；
2. 若产生了新的可验证结论/疑点：用 graph_add 建节点并连边；
3. 若确实没有可记录的内容：直接用一句话说明原因，不要编造。`;

export interface GraphContextFilter extends CallModelInputFilter {
  /** Record a tool call; returns the reminder when the graph is falling behind. */
  afterTool: (name: string) => string | undefined;
}

/**
 * Build the middleware used as `callModelInputFilter`: append the latest graph
 * context and the checkpoint to the instructions for every model call.
 */
export function createGraphContextFilter(
  projection: () => GraphProjection,
  options: ContextOptions & { trigger?: CheckpointTrigger; recordAfterTools?: number } = {},
): GraphContextFilter {
  const recordAfter = options.recordAfterTools ?? GRAPH_RECORD_AFTER_TOOLS;
  let graphTouched = false;
  let toolsSinceGraph = 0;
  const filter = (({ modelData }: { modelData: ModelInputData }): ModelInputData => {
    const status = graphStatus(projection());
    const context = formatGraphContext(status, options);
    const checkpoint = buildCheckpoint(status, options.trigger ?? "after_tool");
    const base = modelData.instructions ?? "";
    const instructions = `${base}\n\n${context}\n\n${checkpoint}`.trimStart();
    return { ...modelData, instructions };
  }) as unknown as GraphContextFilter;
  filter.preserveInputIdentity = true;
  filter.afterTool = (name: string): string | undefined => {
    if (name.startsWith("graph_")) {
      graphTouched = true;
      toolsSinceGraph = 0;
      return undefined;
    }
    toolsSinceGraph += 1;
    if (graphTouched || toolsSinceGraph < recordAfter) return undefined;
    // Remind once per gap, then wait for the model to act.
    graphTouched = true;
    return GRAPH_RECORD_REMINDER;
  };
  return filter;
}
