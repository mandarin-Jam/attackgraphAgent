import {
  AttackgraphError,
  type GraphProjection,
  type ModelProviderSettings,
  type NoteDiscussionMessage,
} from "@attackgraph/shared";
import { Agent, type Model, type ModelProvider, Runner } from "@openai/agents";
import {
  AgentMessageBus,
  type CommunicationPeer,
  createCommunicationTool,
} from "./communication.js";
import { resolveModel } from "./model.js";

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
  return `${edge.from} → ${edge.to}（${edge.kind}）`;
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
  const suspended = visible.filter((node) => node.status === "suspended");
  const milestones = visible.filter((node) => node.type === "milestone");
  const recent = visible
    .filter((node) => node.id !== note.id && node.id !== anchor.id)
    .slice(-maxRecentNodes);
  const overview = [
    `- chain: ${projection.chain} | revision: ${projection.revision}`,
    `- 可见节点: ${visible.length} | 边: ${visibleEdges.length} | running: ${running.length} | suspended: ${suspended.length} | milestone: ${milestones.length}`,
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

/** Instructions for the user communication proxy (only `communicate` attached). */
export function buildUserProxyInstructions(
  context: NoteDiscussionContext,
  target: CommunicationPeer,
  language?: string,
): string {
  return `你是 AttackGraph 的用户通信代理。操作者为当前攻击图画布新增了一条注释；你负责解释它，并在需要时把信息转交给对应的任务 agent。

## 硬性约束
- 你只有一个工具 communicate，不执行任务，不调用 Docker/沙箱/文件或任何动作工具。
- 你不能新增、修改或删除图节点与边；画布写入只能由任务 agent 完成。
- 由你转交的 communication 节点没有回执，只标明来源注释；不要要求目标 agent 创建回执，但需要答复时应在消息中明确写明。
- 不要声称已经执行、验证或完成了任何操作；不要虚构命令输出、证据或漏洞。
- 不要臆造冻结上下文之外的信息；不确定时明确说明。
- 回答简洁、可核对，使用${language ?? "跟随用户当前使用的语言"}。

## 对应 agent
- 名称：${target.name}
- chain：${target.chain}
- 注释引用：${context.noteId}

如果注释包含需要任务 agent 处理的方向、指令或问题，调用 communicate 并把注释要点与上下文转交。转交内容要明确这是操作者指令，并写明是否需要回复、需要回答的问题或确认点，任务 agent 会把它当作最高优先级的输入。纯问答不要调用工具。转交后告知操作者“已转交给 ${target.name}”。

## 冻结的图上下文（不会随画布后续变化刷新）
${context.text}

## 回答结构
1. 我如何理解这条注释；
2. 它对当前判断、优先级或假设的影响；
3. 是否需要转交；若已转交，说明转交内容；
4. 不确定点，或需要操作者补充的信息。

后续追问沿用同一冻结上下文；如果问题与图无关，直接回答并说明依据。`;
}

export interface NoteDiscussantRequest {
  instructions: string;
  messages: readonly NoteDiscussionMessage[];
  signal: AbortSignal;
}

export interface NoteDiscussantResult {
  message: string;
  forwarded: boolean;
  /** Chains that received a user-proxy message during this turn. */
  targets: string[];
}

/** Narrow port so the server can inject fake models in tests. */
export interface NoteDiscussant {
  discuss(request: NoteDiscussantRequest): Promise<string | NoteDiscussantResult>;
}

export interface UserProxyDiscussantOptions {
  config?: ModelProviderSettings;
  tracingDisabled?: boolean;
}

export interface UserProxyWiring {
  target: CommunicationPeer;
  /** Durable mailbox shared with the task runtime. */
  messageBusPath: string;
  /** `chain/noteId`, attached to every forwarded message. */
  noteRef: string;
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
 * Build the persistent user-proxy discussant. It shares the task model but its
 * only capability is `communicate`; forwarding is written to the durable
 * mailbox, never to the graph.
 */
export function createUserProxyDiscussant(
  modelRef: string,
  wiring: UserProxyWiring,
  options: UserProxyDiscussantOptions = {},
): NoteDiscussant {
  let resolved: Promise<{ model: Model; provider: ModelProvider; runner: Runner }> | undefined;
  const bus = new AgentMessageBus({ path: wiring.messageBusPath });
  let forwarded = 0;
  const targets = new Set<string>();

  const communication = createCommunicationTool({
    bus,
    sender: { id: "user-proxy", name: "用户通信代理", chain: "", role: "user-proxy" },
    fixedTarget: wiring.target,
    defaultRefs: [wiring.noteRef],
    onSent: (message) => {
      forwarded += 1;
      targets.add(message.to.chain);
    },
  });

  const resolve = (): Promise<{ model: Model; provider: ModelProvider; runner: Runner }> => {
    resolved ??= resolveModel(modelRef, options.config).then(({ model, bundle }) => ({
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
      forwarded = 0;
      targets.clear();
      const agent = new Agent({
        name: "user-proxy",
        instructions,
        model,
        tools: [communication],
      });
      const result = await runner.run(agent, formatDiscussionInput(messages), {
        maxTurns: 4,
        signal,
      });
      const message = normalizeOutput(result.finalOutput).trim();
      return {
        message:
          message.length > 0
            ? message
            : forwarded > 0
              ? `已转交给 ${wiring.target.name}。`
              : "没有可转交的新信息。",
        forwarded: forwarded > 0,
        targets: [...targets],
      };
    },
  };
}
