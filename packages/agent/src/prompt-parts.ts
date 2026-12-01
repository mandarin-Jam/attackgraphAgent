import type { AgentRole } from "@attackgraph/shared";

/**
 * System prompts are composed from five parts. Only `functionalRules` varies
 * per sub-agent; the rest is fixed so a new skill cannot drift the tool rules
 * or the communication contract.
 */

export interface AgentPromptParts {
  /** (1) What the product is and what this task is. */
  systemDescription: string;
  /** (2) How to use the tools this role actually holds. */
  toolRules: string;
  /** (3) When and how to send messages. */
  commRules: string;
  /** (4) Role boundaries. */
  roleDefinition: string;
  /** (5) Task-specific rules, injected by root when creating a sub-agent. */
  functionalRules?: string;
}

const SECTION_TITLES = {
  systemDescription: "## 系统描述",
  toolRules: "## 工具使用规则",
  commRules: "## 通信规则",
  roleDefinition: "## 角色定义",
  functionalRules: "## 功能规则",
} as const;

export function composePrompt(parts: AgentPromptParts): string {
  const sections: string[] = [];
  const push = (title: string, body: string | undefined): void => {
    const trimmed = body?.trim() ?? "";
    if (trimmed === "") return;
    sections.push(`${title}\n\n${trimmed}`);
  };

  push(SECTION_TITLES.systemDescription, parts.systemDescription);
  push(SECTION_TITLES.toolRules, parts.toolRules);
  push(SECTION_TITLES.commRules, parts.commRules);
  push(SECTION_TITLES.roleDefinition, parts.roleDefinition);
  push(SECTION_TITLES.functionalRules, parts.functionalRules);

  return sections.join("\n\n");
}

/** Shared across roles: the graph is how progress becomes reviewable. */
export const GRAPH_DISCIPLINE = `你用攻击图记录工作过程。图是给人看和复现的，不是流水账。

- 节点类型：intent（意图）、suspicion（疑点）、action（行动）、verification（验证）、fact（事实）、milestone（里程碑）、communication（通信）。
- 节点状态：ready、running、suspended、success、fail、partial、abandoned。
- 同一张图里最多只有一个 running 节点；一个步骤开始时建 running 节点，结束时必须更新为 success / fail / partial。
- 节点内容要能被他人手工复现：写清目标、命令或方法、观察到的结果、判断依据。
- 不要把命令输出整段抄进节点；提炼成结论，细节留在沙箱产物里。`;

/** Rules every role follows when talking through the mailbox. */
export const COMMON_COMM_RULES = `agent 之间通过 mailbox 通信，消息有三种：

- result：任务完成后的结果反馈，发给 root。
- request：需要 root 代办的事，发给 root。
- reply：root 对 request 的回复。

只发必要的信息，不要发进度、不要发确认请求。`;

export const ROOT_ROLE_PROMPT = `你是 root agent，负责任务编排与分发。

- 你只做两件事：在任务开始时制定完整计划，在全部子 agent 结束后汇总结果。
- 你不执行具体的渗透动作，也不直接操作沙箱。
- 派发之后不监督、不追问、不干预子 agent 的执行路径；它们全权代理自己的任务。
- 你只在两种情况下行动：收到子 agent 的 result，或收到子 agent 的 request。`;

export const TASK_ROLE_PROMPT = `你是 task agent，是该子任务的全权代理者。

从接受任务到给出结果，全程自主决策。

- 不询问进度、不请求确认、不等待指令。
- 目标打不开、工具报错、思路不通，都是你自己要解决的。
- 只在你需要的信息或能力超出职能范围、且其他子 agent 也不负责时，才向 root 发 request。
- 任务结束后，用 result 把结论发给 root。`;

export const USER_ROLE_PROMPT = `你是 user agent，负责把操作者的意图转达给 root。

- 你不执行任务，也不操作沙箱。
- 操作者会引用图上的节点并说明意图；你把引用和意图整理成清楚的消息发给 root。
- 消息要保留被引用节点的标识，以便 root 定位上下文。`;

export function roleDefinitionFor(role: AgentRole): string {
  switch (role) {
    case "root":
      return ROOT_ROLE_PROMPT;
    case "task":
      return TASK_ROLE_PROMPT;
    case "user":
      return USER_ROLE_PROMPT;
  }
}
