import { AttackgraphError, type GlobalLimits } from "@attackgraph/shared";

export interface QuotaLease {
  readonly id: string;
  readonly released: boolean;
  release(): void;
}

export interface QuotaSnapshot {
  tasks: number;
  agents: number;
  sandboxes: number;
  perTask: Array<{ taskId: string; agents: number; sandboxes: number }>;
}

export interface AgentAcquireOptions {
  taskMaxAgents: number;
}

export interface SandboxAcquireOptions {
  taskMaxSandboxes: number;
  agentId?: string;
}

interface LeaseState {
  active: boolean;
}

class Lease implements QuotaLease {
  readonly id: string;
  private readonly state: LeaseState;
  private readonly onRelease: () => void;

  constructor(id: string, state: LeaseState, onRelease: () => void) {
    this.id = id;
    this.state = state;
    this.onRelease = onRelease;
  }

  get released(): boolean {
    return !this.state.active;
  }

  release(): void {
    if (!this.state.active) return;
    this.state.active = false;
    this.onRelease();
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new AttackgraphError("VALIDATION_ERROR", `${name} 必须为正整数`, { [name]: value });
  }
}

function assertTaskId(taskId: string): void {
  if (taskId.trim().length === 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "taskId 不能为空");
  }
}

/**
 * SBX-5: admission control for tasks, agents, and sandboxes. Leases are
 * in-memory and must be released on the matching lifecycle end.
 */
export class QuotaManager {
  readonly limits: GlobalLimits;

  private readonly tasks = new Set<string>();
  private readonly agents = new Map<string, { taskId: string; agentId: string }>();
  private readonly sandboxes = new Map<string, { taskId: string }>();
  private sequence = 0;

  constructor(limits: GlobalLimits) {
    assertPositiveInteger(limits.max_concurrent_tasks, "max_concurrent_tasks");
    assertPositiveInteger(limits.max_total_agents, "max_total_agents");
    assertPositiveInteger(limits.max_total_sandboxes, "max_total_sandboxes");
    this.limits = limits;
  }

  acquireTask(taskId: string): QuotaLease {
    assertTaskId(taskId);
    if (this.tasks.has(taskId)) {
      throw new AttackgraphError("CONFLICT", `任务已在运行并占用配额: ${taskId}`, {
        scope: "task",
        taskId,
      });
    }
    if (this.tasks.size >= this.limits.max_concurrent_tasks) {
      throw this.exceeded("task", taskId, this.limits.max_concurrent_tasks);
    }
    const state: LeaseState = { active: true };
    this.tasks.add(taskId);
    return this.lease(state, () => this.tasks.delete(taskId));
  }

  acquireAgent(taskId: string, agentId: string, options: AgentAcquireOptions): QuotaLease {
    assertTaskId(taskId);
    if (agentId.trim().length === 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "agentId 不能为空");
    }
    assertPositiveInteger(options.taskMaxAgents, "taskMaxAgents");
    const key = `${taskId}\u0000${agentId}`;
    if (this.agents.has(key)) {
      throw new AttackgraphError("CONFLICT", `agent 已在运行: ${agentId}`, {
        scope: "agent",
        taskId,
        agentId,
      });
    }
    if (this.taskAgentCount(taskId) >= options.taskMaxAgents) {
      throw this.exceeded("agent", taskId, options.taskMaxAgents, agentId);
    }
    if (this.agents.size >= this.limits.max_total_agents) {
      throw this.exceeded("agent", taskId, this.limits.max_total_agents, agentId);
    }
    const state: LeaseState = { active: true };
    this.agents.set(key, { taskId, agentId });
    return this.lease(state, () => this.agents.delete(key));
  }

  acquireSandbox(taskId: string, options: SandboxAcquireOptions): QuotaLease {
    assertTaskId(taskId);
    assertPositiveInteger(options.taskMaxSandboxes, "taskMaxSandboxes");
    if (this.taskSandboxCount(taskId) >= options.taskMaxSandboxes) {
      throw this.exceeded("sandbox", taskId, options.taskMaxSandboxes, options.agentId);
    }
    if (this.sandboxes.size >= this.limits.max_total_sandboxes) {
      throw this.exceeded("sandbox", taskId, this.limits.max_total_sandboxes, options.agentId);
    }
    const state: LeaseState = { active: true };
    const id = `sandbox-${++this.sequence}`;
    this.sandboxes.set(id, { taskId });
    return this.lease(state, () => this.sandboxes.delete(id));
  }

  activeTasks(): number {
    return this.tasks.size;
  }

  activeAgents(taskId?: string): number {
    if (taskId === undefined) return this.agents.size;
    return this.taskAgentCount(taskId);
  }

  activeSandboxes(taskId?: string): number {
    if (taskId === undefined) return this.sandboxes.size;
    return this.taskSandboxCount(taskId);
  }

  snapshot(taskId?: string): QuotaSnapshot {
    const taskIds =
      taskId === undefined
        ? [...new Set([...this.tasks, ...[...this.agents.values()].map((entry) => entry.taskId)])]
        : [taskId];
    return {
      tasks: this.tasks.size,
      agents: this.agents.size,
      sandboxes: this.sandboxes.size,
      perTask: taskIds.map((id) => ({
        taskId: id,
        agents: this.taskAgentCount(id),
        sandboxes: this.taskSandboxCount(id),
      })),
    };
  }

  private taskAgentCount(taskId: string): number {
    let count = 0;
    for (const entry of this.agents.values()) {
      if (entry.taskId === taskId) count += 1;
    }
    return count;
  }

  private taskSandboxCount(taskId: string): number {
    let count = 0;
    for (const entry of this.sandboxes.values()) {
      if (entry.taskId === taskId) count += 1;
    }
    return count;
  }

  private exceeded(
    scope: "task" | "agent" | "sandbox",
    taskId: string,
    limit: number,
    agentId?: string,
  ): AttackgraphError {
    const label = scope === "task" ? "任务" : scope === "agent" ? "agent" : "沙箱";
    return new AttackgraphError("CONFLICT", `${label}并发已达到上限 ${limit}`, {
      scope,
      taskId,
      limit,
      ...(agentId === undefined ? {} : { agentId }),
    });
  }

  private lease(state: LeaseState, onRelease: () => void): QuotaLease {
    return new Lease(`lease-${++this.sequence}`, state, onRelease);
  }
}
