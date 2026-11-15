import {
  AttackgraphError,
  type GraphProjection,
  type NoteDiscussionMessage,
} from "@attackgraph/shared";
import { Agent, type Model, type ModelProvider, Runner } from "@openai/agents";
import { type ModelProviderEnv, resolveModel } from "./model.js";

/**
 * Read-only note discussion: freeze the annotation context once, then answer
 * follow-up questions without ever touching the graph or the event log.
 */

type ProjectionNode = GraphProjection["nodes"][number];
type ProjectionEdge = GraphProjection["edges"][number];

export interface NoteDiscussionContextOptions {
  /** Hard character budget for the frozen context block. */
  maxChars?: number;
  /** Per-line clip for node lines. */
  maxLineChars?: number;
  /** Maximum neighbour nodes listed per direction. */
  maxNeighbors?: number;
  /** Maximum lines rendered for the bound node. */
  maxAnchorLines?: number;
  /** Maximum recent nodes in the chain overview. */
  maxRecentNodes?: number;
}

export interface NoteDiscussionContextStats {
  nodes: number;
  edges: number;
  truncated: boolean;
}

export interface NoteDiscussionContext {
  noteId: string;
  noteLines: string[];
  anchor: {
    id: string;
    title: string;
    type: string;
    status: string;
  };
  /** Deterministic, budgeted description injected into the instructions. */
  text: string;
  stats: NoteDiscussionContextStats;
}

export const NOTE_DISCUSSION_OPENING_PROMPT =
  "请基于这条注释和冻结的图上下文，说明这条注释带来的新推理方向。";

const DEFAULT_MAX_CHARS = 8000;
const DEFAULT_MAX_LINE_CHARS = 300;
const DEFAULT_MAX_NEIGHBORS = 8;
const DEFAULT_MAX_ANCHOR_LINES = 5;
const DEFAULT_MAX_RECENT_NODES = 8;
const TRUNCATION_MARKER = "\n（上下文已按预算截断）";

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function nodeLines(node: ProjectionNode, maxLines: number, maxLineChars: number): string[] {
  return node.lines
    .filter((line) => line.trim().length > 0)
    .slice(0, maxLines)
    .map((line) => `  · ${clip(line.trim(), maxLineChars)}`);
}

function describeNode(node: ProjectionNode, maxLines: number, maxLineChars: number): string {
  const label = node.type === "note" ? "[用户注释] " : "";
  const head = `- ${node.id}（${node.type}/${node.status}）${label}${clip(node.title, 160)}`;
  const details = nodeLines(node, maxLines, maxLineChars);
  return details.length === 0 ? head : `${head}\n${details.join("\n")}`;
}

function edgeLine(edge: ProjectionEdge): string {
  const label = edge.label.trim() === "" ? "" : `「${clip(edge.label.trim(), 80)}」`;
  return `${edge.from} → ${edge.to}（${edge.kind}${label}）`;
}

function validateNote(
  projection: GraphProjection,
  noteId: string,
): { note: ProjectionNode; anchor: ProjectionNode } {
  const note = projection.nodes.find((node) => node.id === noteId);
  if (note === undefined || note.archived) {
    throw new AttackgraphError("VALIDATION_ERROR", "注释节点不存在或已归档", { note: noteId });
  }
  if (note.type !== "note") {
    throw new AttackgraphError("VALIDATION_ERROR", "只有注释节点可以发起 Agent 讨论", {
      note: noteId,
      type: note.type,
    });
  }
  if (note.lines.length === 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "注释内容为空", { note: noteId });
  }
  if (note.anchor === undefined) {
    throw new AttackgraphError("VALIDATION_ERROR", "注释未绑定节点", { note: noteId });
  }
  const anchor = projection.nodes.find((node) => node.id === note.anchor && !node.archived);
  if (anchor === undefined) {
    throw new AttackgraphError("VALIDATION_ERROR", "绑定节点不存在或已归档", {
      note: noteId,
      anchor: note.anchor,
    });
  }
  return { note, anchor };
}

/**
 * Build the frozen context for one operator annotation. Priority order:
 * note text, bound node, one-hop neighbours, then chain overview. Everything
 * beyond the budget is dropped deterministically and marked as truncated.
 */
export function buildNoteDiscussionContext(
  projection: GraphProjection,
  noteId: string,
  options: NoteDiscussionContextOptions = {},
): NoteDiscussionContext {
  const { note, anchor } = validateNote(projection, noteId);

  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const maxLineChars = options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
  const maxNeighbors = options.maxNeighbors ?? DEFAULT_MAX_NEIGHBORS;
  const maxAnchorLines = options.maxAnchorLines ?? DEFAULT_MAX_ANCHOR_LINES;
  const maxRecentNodes = options.maxRecentNodes ?? DEFAULT_MAX_RECENT_NODES;

  const visible = projection.nodes.filter((node) => !node.archived);
  const visibleIds = new Set(visible.map((node) => node.id));
  const visibleEdges = projection.edges.filter(
    (edge) => visibleIds.has(edge.from) && visibleIds.has(edge.to),
  );
  const visibleById = new Map(visible.map((node) => [node.id, node]));

  const sections: string[] = [];
  let length = 0;
  let truncated = false;
  let listedNodes = 0;
  let listedEdges = 0;

  const append = (section: string): boolean => {
    if (truncated) return false;
    const separator = sections.length === 0 ? "" : "\n\n";
    const remaining = maxChars - length - separator.length;
    if (section.length <= remaining) {
      sections.push(section);
      length += separator.length + section.length;
      return true;
    }
    if (remaining > TRUNCATION_MARKER.length + 20) {
      sections.push(
        `${section.slice(0, remaining - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`,
      );
      length = maxChars;
    } else {
      truncated = true;
    }
    truncated = true;
    return false;
  };

  const noteBody = note.lines
    .filter((line) => line.trim().length > 0)
    .map((line) => `- ${clip(line.trim(), maxLineChars)}`)
    .join("\n");
  append(`## 注释（${note.id}，操作者写入）\n${noteBody}`);

  const anchorBody = describeNode(anchor, maxAnchorLines, maxLineChars);
  append(`## 绑定节点\n${anchorBody}`);
  listedNodes += 1;

  const inbound = visibleEdges.filter((edge) => edge.to === anchor.id).slice(0, maxNeighbors);
  if (inbound.length > 0) {
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const edge of inbound) {
      lines.push(`- ${edgeLine(edge)}`);
      const source = visibleById.get(edge.from);
      if (source !== undefined && !seen.has(source.id)) {
        seen.add(source.id);
        lines.push(describeNode(source, 2, maxLineChars));
      }
      listedEdges += 1;
    }
    listedNodes += seen.size;
    append(`## 上游节点（一跳）\n${lines.join("\n")}`);
  }

  const outbound = visibleEdges.filter((edge) => edge.from === anchor.id).slice(0, maxNeighbors);
  if (outbound.length > 0) {
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const edge of outbound) {
      lines.push(`- ${edgeLine(edge)}`);
      const target = visibleById.get(edge.to);
      if (target !== undefined && !seen.has(target.id)) {
        seen.add(target.id);
        lines.push(describeNode(target, 2, maxLineChars));
      }
      listedEdges += 1;
    }
    listedNodes += seen.size;
    append(`## 下游节点（一跳）\n${lines.join("\n")}`);
  }

  const running = visible.filter((node) => node.status === "running");
  const reports = visible.filter((node) => node.type === "report");
  const recent = visible
    .filter((node) => node.id !== note.id && node.id !== anchor.id)
    .slice(-maxRecentNodes);
  const overview = [
    `- chain: ${projection.chain} | revision: ${projection.revision}`,
    `- 可见节点: ${visible.length} | 边: ${visibleEdges.length} | running: ${running.length} | REPORT: ${reports.length}`,
    ...(recent.length === 0
      ? []
      : ["- 最近节点：", ...recent.map((node) => describeNode(node, 1, maxLineChars))]),
  ].join("\n");
  append(`## 同链上下文（冻结于注释创建时）\n${overview}`);

  return {
    noteId: note.id,
    noteLines: [...note.lines],
    anchor: {
      id: anchor.id,
      title: anchor.title,
      type: anchor.type,
      status: anchor.status,
    },
    text: sections.join("\n\n"),
    stats: { nodes: listedNodes, edges: listedEdges, truncated },
  };
}

/** Instructions for the read-only discussion model call (no tools attached). */
export function buildNoteDiscussionInstructions(
  context: NoteDiscussionContext,
  language?: string,
): string {
  return `你是 AttackGraph 的只读分析助手。操作者为当前攻击图画布新增了一条注释，你需要说明它带来的推理变化。

## 硬性约束
- 你只能阅读下面冻结的图上下文，不能执行任何动作，也没有任何工具。
- 不要声称已经执行、验证或完成了任何操作；不要虚构命令输出、证据或漏洞。
- 不要要求写入画布、新增/修改节点或边；本次回答不改变画布进展。
- 上下文没有提供的信息不要臆造；不确定时明确说明。
- 回答简洁、可核对，使用${language ?? "跟随用户当前使用的语言"}。

## 冻结的图上下文（不会随画布后续变化刷新）
${context.text}

## 回答结构
1. 我如何理解这条注释；
2. 它对当前判断、优先级或假设的影响；
3. 接下来值得关注/验证的方向（只描述，不执行）；
4. 不确定点，或需要操作者补充的信息。

后续追问沿用同一冻结上下文；如果问题与图无关，直接回答并说明依据。`;
}

export interface NoteDiscussantRequest {
  instructions: string;
  messages: readonly NoteDiscussionMessage[];
  signal: AbortSignal;
}

/** Narrow port so the server can inject fake models in tests. */
export interface NoteDiscussant {
  discuss(request: NoteDiscussantRequest): Promise<string>;
}

export interface ModelNoteDiscussantOptions {
  env?: ModelProviderEnv;
  tracingDisabled?: boolean;
}

function formatDiscussionInput(messages: readonly NoteDiscussionMessage[]): string {
  const last = messages[messages.length - 1];
  if (last === undefined) return NOTE_DISCUSSION_OPENING_PROMPT;
  const history = messages.slice(0, -1);
  const current = `${last.role === "user" ? "用户" : "助手"}：${last.content}`;
  if (history.length === 0) return last.content;
  const transcript = history
    .map((message) => `${message.role === "user" ? "用户" : "助手"}：${message.content}`)
    .join("\n");
  return `## 对话记录\n${transcript}\n\n## 当前问题\n${current}`;
}

function normalizeOutput(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Build a tool-free discussant over the same provider/model stack as the task
 * agent. Provider resolution is lazy so a missing API key only fails on use.
 */
export function createModelNoteDiscussant(
  modelRef: string,
  options: ModelNoteDiscussantOptions = {},
): NoteDiscussant {
  let resolved: Promise<{ model: Model; provider: ModelProvider; runner: Runner }> | undefined;

  const resolve = (): Promise<{ model: Model; provider: ModelProvider; runner: Runner }> => {
    resolved ??= resolveModel(modelRef, options.env ?? process.env).then(({ model, bundle }) => ({
      model,
      provider: bundle.provider,
      runner: new Runner({
        tracingDisabled: options.tracingDisabled ?? true,
        modelProvider: bundle.provider,
      }),
    }));
    return resolved;
  };

  return {
    async discuss({ instructions, messages, signal }) {
      const { model, runner } = await resolve();
      const agent = new Agent({ name: "note-discussion", instructions, model });
      const result = await runner.run(agent, formatDiscussionInput(messages), {
        maxTurns: 1,
        signal,
      });
      return normalizeOutput(result.finalOutput);
    },
  };
}
