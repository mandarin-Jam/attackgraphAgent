import { AttackgraphError, ChainNameSchema, DEFAULT_CONCURRENCY } from "@attackgraph/shared";
import { type FunctionTool, type ToolInputParameters, tool } from "@openai/agents";
import { z } from "zod";
import { GraphToolService, type GraphToolStore } from "./graph-tools.js";
import type { AgentSkill, SkillCatalog } from "./skills.js";

export const CREATE_AGENT_TOOL = "create_agent";
const MAX_CHAIN_LENGTH = 64;

export type SubAgentStatus = "running" | "completed" | "paused" | "cancelled" | "error";

export interface SubAgentRequest {
  name: string;
  task: string;
  /** Skill pack loaded by the coordinator and injected into the subagent prompt. */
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
  /** When provided, `create_agent` requires a known skill name. */
  skills?: SkillCatalog;
  /** Maximum concurrently running subagents (task `concurrency.max_agents`). */
  maxAgents?: number;
  signal?: AbortSignal;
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
  private readonly maxAgents: number;
  private readonly signal: AbortSignal | undefined;
  private readonly now: () => Date;
  private readonly agents = new Map<string, SubAgentRecord>();
  private readonly chains = new Set<string>();
  private readonly links: GraphToolService;
  private sequence = 0;

  constructor(options: MultiAgentCoordinatorOptions) {
    this.parentStore = options.parentStore;
    this.executor = options.executor;
    this.skills = options.skills;
    this.maxAgents = options.maxAgents ?? DEFAULT_CONCURRENCY.max_agents;
    this.signal = options.signal;
    this.now = options.now ?? (() => new Date());
    this.links = new GraphToolService(options.parentStore);
    if (!Number.isInteger(this.maxAgents) || this.maxAgents <= 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "maxAgents 必须为正整数");
    }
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
    if (this.skills !== undefined) {
      if (request.skill === undefined || request.skill.trim().length === 0) {
        throw new AttackgraphError("VALIDATION_ERROR", "创建 subagent 必须指定 skill", {
          available: this.skills.list().map((skill) => skill.name),
        });
      }
    }
    const skill =
      request.skill === undefined ? undefined : this.skills?.require(request.skill.trim());
    if (this.signal?.aborted === true) {
      throw new AttackgraphError("AGENT_ERROR", "父任务已取消，不能创建 subagent");
    }
    if (this.activeCount() >= this.maxAgents) {
      throw new AttackgraphError("AGENT_ERROR", `并发 subagent 已达到上限 ${this.maxAgents}`, {
        maxAgents: this.maxAgents,
      });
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
        ...(this.signal === undefined ? {} : { signal: this.signal }),
        parent: { chain: this.parentStore.chain, agent: this.parentStore.agent },
      });

      const refs = [chain, ...(outcome.refs ?? [])];
      record.status = outcome.status;
      record.refs = refs;
      if (outcome.output !== undefined) record.output = outcome.output;
      if (outcome.error !== undefined) record.error = outcome.error;

      await this.links.link({
        title: `${record.name}（${outcome.status}）`,
        lines: [
          `任务：${record.task}`,
          `chain：${chain}`,
          ...(outcome.output === undefined ? [] : [`结果：${outcome.output}`]),
          ...(outcome.error === undefined ? [] : [`错误：${outcome.error}`]),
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
        await this.links.link({
          title: `${record.name}（失败）`,
          lines: [`任务：${record.task}`, `chain：${chain}`, `错误：${record.error}`],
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
      skill: z.string().min(1).max(64).describe("必填：从系统提示词的技能目录中选择技能名"),
      chain: ChainNameSchema.optional().describe("可选：显式指定独立 chain 名"),
      model: z.string().min(1).max(200).optional().describe("可选：覆盖 subagent 模型"),
    });

    return tool({
      name: CREATE_AGENT_TOOL,
      description:
        "创建一个独立 subagent 执行子任务，并将指定 skill 的正文注入其系统提示词。subagent 拥有自己的 chain；完成后父 chain 会收到一个带 refs 的 communication 节点，子 chain 也会创建回指父 chain 的 communication 回执，从而支持双向跳转。",
      parameters: schema,
      execute: async (input) => JSON.stringify(await this.create(input)),
    });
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
