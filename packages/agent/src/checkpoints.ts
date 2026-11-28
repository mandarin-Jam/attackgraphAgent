import type { GraphProjection } from "@attackgraph/shared";
import type { CallModelInputFilter, ModelInputData } from "@openai/agents";
import { type GraphStatus, graphStatus, type NodeRef } from "./graph-tools.js";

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
  const label = node.type === "note" ? "[用户] " : "";
  return `- ${node.id} | ${label}${clip(node.title, maxTitleChars)}`;
}

function describeNodeRef(ref: NodeRef, maxTitleChars: number): string {
  const details = ref.lines.slice(0, 2).map((line) => clip(line, 200));
  const title = clip(ref.title, maxTitleChars);
  const suffix = details.length === 0 ? "" : `\n      · ${details.join(" / ")}`;
  return `${ref.id}（${ref.type}/${ref.status}）${title}${suffix}`;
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

  if (status.operatorNotes.length > 0) {
    const noteLines: string[] = [
      "以下内容由操作者直接写入本画布，优先级高于自动规划；请在后续行动中体现。",
    ];
    for (const note of status.operatorNotes) {
      noteLines.push(`- ${note.id}`);
      for (const line of note.lines) noteLines.push(`  - ${clip(line, 300)}`);
      noteLines.push(`  绑定节点：${describeNodeRef(note.anchor, maxTitleChars)}`);
    }
    const noteText = noteLines.join("\n");
    lines.push("### 操作者注释（优先于自动规划）");
    lines.push(
      noteText.length <= 2000 ? noteText : `${clip(noteText, 1997)}\n（操作者注释已截断）`,
    );
  }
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

  const progress =
    status.counts.running === 0
      ? "\n\n当前没有 running 节点。如果任务仍在推进，先 graph_add 一个 running 节点，或恢复 suspended 节点；不要在没有进行中节点时连续执行工具。"
      : "";
  return `## 记录检查点（软提醒）${progress}
先判断这个动作是否值得记录：
- 是否改变了攻击状态（会话/权限/凭据/文件/可达性）？
- 是否产生了新的证据或线索？
- 失败是否包含可复用信息？
- 是否到达阶段边界或使用了其他 agent 的信息？
如果答案都是否，不要为了记录而记录。若值得记录：新状态用 graph_add，同一件事的状态推进用 graph_update；未完成的节点用 running 并在完成后立即收尾。`;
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
