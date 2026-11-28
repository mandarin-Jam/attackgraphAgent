import { AttackgraphError, ChainNameSchema } from "@attackgraph/shared";
import { type FunctionTool, type ToolInputParameters, tool } from "@openai/agents";
import { z } from "zod";
import { GraphToolService, type GraphToolStore, type LinkResult } from "./graph-tools.js";
import { EMPTY_SKILL_CATALOG, type AgentSkill, type SkillCatalog } from "./skills.js";

export const CREATE_AGENT_TOOL = "create_agent";
const MAX_CHAIN_LENGTH = 64;
const MAX_COMMUNICATION_LINE = 1900;

function clipLine(value: string, max = MAX_COMMUNICATION_LINE): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export type SubAgentStatus = "running" | "completed" | "paused" | "cancelled" | "error";

export interface SubAgentRequest {
  name: string;
  task: string;
  /** Optional skill pack; when set it is injected into the subagent prompt. */
  skill?: string;
  chain?: string;
  model?: string;
}

export interface SubAgentExecutionContext {
  id: string;
  chain: string;
  agent: string;
  task: string;
  skill?: AgentSkill;
  model?: string;
  signal?: AbortSignal;
  parent: { chain: string; agent: string };
}

export interface SubAgentOutcome {
  status: Exclude<SubAgentStatus, "running">;
  output?: string;
  error?: string;
  /** Extra refs (e.g. `chain/node`) to cite from the parent chain. */
  refs?: string[];
  serializedState?: string;
}

export interface SubAgentExecutor {
  run(context: SubAgentExecutionContext): Promise<SubAgentOutcome>;
}

export interface SubAgentRecord {
  id: string;
  name: string;
  chain: string;
  task: string;
  status: SubAgentStatus;
  output?: string;
  error?: string;
  refs: string[];
  createdAt: string;
  completedAt?: string;
}

export interface MultiAgentCoordinatorOptions {
  parentStore: GraphToolStore;
  executor: SubAgentExecutor;
  /** When provided, an explicitly requested skill name must exist. */
  skills?: SkillCatalog;
  /** A signal or a getter for the current signal; the getter survives pause/resume. */
  signal?: AbortSignal | (() => AbortSignal);
  now?: () => Date;
}

function slug(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_.]+$/, "");
  return cleaned.length === 0 ? "agent" : cleaned.toLowerCase();
}

function nodeStatusFor(
  status: Exclude<SubAgentStatus, "running">,
): "success" | "fail" | "partial" | "abandoned" {
  switch (status) {
    case "completed":
      return "success";
    case "error":
      return "fail";
    case "paused":
      return "partial";
    case "cancelled":
      return "abandoned";
  }
}

/**
 * AGT-6: multi-agent coordination. Each subagent runs on an independent chain;
 * when it finishes, the parent chain gets a `communication` node whose refs
 * point at the subagent chain (and any nodes it reported).
 */
export class MultiAgentCoordinator {
  readonly parentStore: GraphToolStore;
  private readonly executor: SubAgentExecutor;
  private readonly skills: SkillCatalog | undefined;
  private readonly signal: AbortSignal | (() => AbortSignal) | undefined;
  private readonly now: () => Date;
  private readonly agents = new Map<string, SubAgentRecord>();
  private readonly chains = new Set<string>();
  private readonly links: GraphToolService;
  private linkTail: Promise<void> = Promise.resolve();
  private sequence = 0;

  constructor(options: MultiAgentCoordinatorOptions) {
    this.parentStore = options.parentStore;
    this.executor = options.executor;
    this.skills = options.skills;
    this.signal = options.signal;
    this.now = options.now ?? (() => new Date());
    this.links = new GraphToolService(options.parentStore);
  }

  list(): SubAgentRecord[] {
    return [...this.agents.values()];
  }

  activeCount(): number {
    return [...this.agents.values()].filter((agent) => agent.status === "running").length;
  }

  /** Create (and await) one subagent. Used by the `create_agent` tool. */
  async create(request: SubAgentRequest): Promise<SubAgentRecord> {
    if (request.name.trim().length === 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "subagent 名称不能为空");
    }
    if (request.task.trim().length === 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "subagent 任务不能为空");
    }
    const skill =
      request.skill === undefined
        ? undefined
        : (this.skills ?? EMPTY_SKILL_CATALOG).require(request.skill.trim());
    const signal = typeof this.signal === "function" ? this.signal() : this.signal;
    if (signal?.aborted === true) {
      throw new AttackgraphError("AGENT_ERROR", "父任务已取消，不能创建 subagent");
    }

    this.sequence += 1;
    const id = `sub-${this.sequence}`;
    const chain = this.allocateChain(request.chain, request.name);
    const record: SubAgentRecord = {
      id,
      name: request.name.trim(),
      chain,
      task: request.task,
      status: "running",
      refs: [],
      createdAt: this.now().toISOString(),
    };
    this.agents.set(id, record);

    try {
      const outcome = await this.executor.run({
        id,
        chain,
        agent: record.name,
        task: request.task,
        ...(skill === undefined ? {} : { skill }),
        ...(request.model === undefined ? {} : { model: request.model }),
        ...(signal === undefined ? {} : { signal }),
        parent: { chain: this.parentStore.chain, agent: this.parentStore.agent },
      });

      const refs = [chain, ...(outcome.refs ?? [])];
      record.status = outcome.status;
      record.refs = refs;
      if (outcome.output !== undefined) record.output = outcome.output;
      if (outcome.error !== undefined) record.error = outcome.error;

      await this.link({
        title: `${record.name}（${outcome.status}）`,
        lines: [
          `任务：${clipLine(record.task)}`,
          `chain：${chain}`,
          ...(outcome.output === undefined ? [] : [`结果：${clipLine(outcome.output)}`]),
          ...(outcome.error === undefined ? [] : [`错误：${clipLine(outcome.error)}`]),
        ],
        status: nodeStatusFor(outcome.status),
        refs,
        client_event_id: `${id}:link`,
      });
      record.completedAt = this.now().toISOString();
      return record;
    } catch (error) {
      record.status = "error";
      record.error = error instanceof Error ? error.message : String(error);
      record.completedAt = this.now().toISOString();
      try {
        await this.link({
          title: `${record.name}（失败）`,
          lines: [
            `任务：${clipLine(record.task)}`,
            `chain：${chain}`,
            `错误：${clipLine(record.error ?? "unknown error")}`,
          ],
          status: "fail",
          refs: [chain],
          client_event_id: `${id}:link`,
        });
      } catch {
        // The tool call still reports the original error.
      }
      throw error;
    }
  }

  /** SDK tool definition with `name`/`task`/`chain`/`model` parameters. */
  tool(): FunctionTool<unknown, ToolInputParameters, unknown> {
    const schema = z.strictObject({
      name: z.string().min(1).max(64).describe("subagent 名称，用于节点标题与 chain 派生"),
      task: z.string().min(1).max(8000).describe("交给 subagent 的完整任务说明"),
      skill: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe("可选：从系统提示词的技能目录中选择技能名；没有匹配技能时省略"),
      chain: ChainNameSchema.optional().describe("可选：显式指定独立 chain 名"),
      model: z.string().min(1).max(200).optional().describe("可选：覆盖 subagent 模型"),
    });

    return tool({
      name: CREATE_AGENT_TOOL,
      description:
        "root 在任务包含可独立阶段或需要专业技能时使用。创建一个独立 subagent 执行子任务；skill 可选，指定时把该技能正文注入 subagent 的系统提示词，省略时启动通用执行 agent。subagent 拥有自己的 chain；完成后父 chain 会收到一个带 refs 的 communication 节点，子 chain 也会创建回指父 chain 的 communication 回执，从而支持双向跳转。",
      parameters: schema,
      execute: async (input) => JSON.stringify(await this.create(input)),
    });
  }

  /** Serialize result links so parallel subagents cannot allocate the same node id. */
  private link(input: Parameters<GraphToolService["link"]>[0]): Promise<LinkResult> {
    const run = () => this.links.link(input);
    const operation = this.linkTail.then(run, run);
    this.linkTail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private allocateChain(explicit: string | undefined, name: string): string {
    if (explicit !== undefined) {
      const parsed = ChainNameSchema.safeParse(explicit);
      if (!parsed.success) {
        throw new AttackgraphError("VALIDATION_ERROR", `非法 chain 名: ${explicit}`);
      }
      if (this.chains.has(explicit) || explicit === this.parentStore.chain) {
        throw new AttackgraphError("CONFLICT", `chain 已被使用: ${explicit}`);
      }
      this.chains.add(explicit);
      return explicit;
    }

    const parent = this.parentStore.chain;
    const suffix = slug(name);
    const base = `${parent}.${suffix}`.slice(0, MAX_CHAIN_LENGTH);
    let candidate = base;
    let counter = 2;
    while (this.chains.has(candidate) || candidate === parent) {
      const tail = `-${counter}`;
      candidate = `${base.slice(0, MAX_CHAIN_LENGTH - tail.length)}${tail}`;
      counter += 1;
    }
    this.chains.add(candidate);
    return candidate;
  }
}

export function createCreateAgentTool(
  coordinator: MultiAgentCoordinator,
): FunctionTool<unknown, ToolInputParameters, unknown> {
  return coordinator.tool();
}
