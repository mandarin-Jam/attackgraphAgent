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
在切换目标/交接/结束前自检：里程碑总结、running/suspended 收尾、孤立节点解释。
${problems.length === 0 ? "当前检查未发现问题；如任务结果已明确，调用 graph_summary 收尾。" : `当前发现：${problems.join("；")}。请先补齐记录或说明，再继续。`}
这一步不会阻塞；但不要用编造内容通过检查。`;
  }

  const problems: string[] = [];
  if (status.counts.running === 0 && status.counts.nodes > 0) {
    problems.push("当前没有 running 节点（本轮若仍在推进，先 graph_add 或恢复一个 running 节点）");
  }
  if (status.isolated.length >= 1) {
    problems.push(`${status.isolated.length} 个节点无连线（孤立节点，需补因果/时序边）`);
  }
  if (status.counts.suspended > 0) {
    problems.push(`${status.counts.suspended} 个 suspended 节点未恢复或收尾`);
  }

  const heading =
    problems.length === 0
      ? "## 每轮图维护检查点（强制图维护｜动作自主）"
      : "## 每轮图维护检查点（强制图维护｜当前图不健康，需先处理）";

  const status$ =
    problems.length === 0
      ? "- 图健康检查：通过（无孤立节点、无悬空 suspended）。"
      : `- 图健康检查：**发现问题** —— ${problems.join("；")}。`;

  return `${heading}
图维护与推理同等优先级：本轮结束前必须完成一次图维护——评估上图状态，并自行决定需要哪些调整。强制的是"完成这次维护"，不是"必须新增/修改节点"；具体动作由你按本轮推理判断，可能什么都不需要改。
1. 上图已注入当前图状态；确认是否有孤立节点、残留 running、悬空 suspended、未落图的结论。
2. 按评估结果自选动作：收尾用 graph_update（success/fail/partial + title/lines/refs）；新语义单元用 graph_add 连边；细化内容用 graph_update，长输出先 graph_observe 摘要。
3. 若本轮确无新语义单元，可只更新当前 running 的 lines，或不做结构改动；不要为满足流程而堆砌节点。
${status$}
判定是否值得记录：攻击状态（会话/权限/凭据/文件/可达性）是否改变、是否产生新证据/线索、失败是否含可复用信息、是否到达阶段边界或用了其他 agent 的信息。不得记录未发生或未验证的内容；发现问题应据实修复后再继续推理。`;
}

/**
 * Build the middleware used as `callModelInputFilter`: append the latest graph
 * context and the checkpoint to the instructions for every model call.
 */
export function createGraphContextFilter(
  projection: () => GraphProjection,
  options: ContextOptions & { trigger?: CheckpointTrigger } = {},
): CallModelInputFilter {
  const filter = (({ modelData }: { modelData: ModelInputData }): ModelInputData => {
    const status = graphStatus(projection());
    const context = formatGraphContext(status, options);
    const checkpoint = buildCheckpoint(status, options.trigger ?? "after_tool");
    const base = modelData.instructions ?? "";
    const instructions = `${base}\n\n${context}\n\n${checkpoint}`.trimStart();
    return { ...modelData, instructions };
  }) as CallModelInputFilter;
  filter.preserveInputIdentity = true;
  return filter;
}
