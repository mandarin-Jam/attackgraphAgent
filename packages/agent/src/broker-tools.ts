import {
  BROKER_TOOL_NAME_PATTERN,
  type BrokerToolDescriptor,
  MAX_BROKER_TOOLS,
} from "@attackgraph/sandbox";
import { AttackgraphError } from "@attackgraph/shared";
import { tool } from "@openai/agents";

/**
 * Tools declared by the sandbox image (or a task-provided manifest) and exposed
 * through the container-side Tool Broker. Schemas are passed through as JSON
 * Schema; the broker validates and executes the declared command in-container.
 */

export interface BrokerToolPort {
  callBrokerTool(name: string, input: unknown): Promise<unknown>;
}

export interface BrokerToolOptions {
  /** Names already used by built-in or graph/report tools. */
  reservedNames?: readonly string[];
}

export function createBrokerTools(
  port: BrokerToolPort,
  descriptors: readonly BrokerToolDescriptor[],
  options: BrokerToolOptions = {},
): ReturnType<typeof tool>[] {
  if (descriptors.length > MAX_BROKER_TOOLS) {
    throw new AttackgraphError(
      "VALIDATION_ERROR",
      `镜像声明的工具数量超过上限 ${MAX_BROKER_TOOLS}`,
    );
  }
  const reserved = new Set(options.reservedNames ?? []);
  const seen = new Set<string>();
  const tools: ReturnType<typeof tool>[] = [];

  for (const descriptor of descriptors) {
    if (!BROKER_TOOL_NAME_PATTERN.test(descriptor.name)) {
      throw new AttackgraphError("VALIDATION_ERROR", `镜像工具名非法: ${descriptor.name}`);
    }
    if (reserved.has(descriptor.name)) {
      throw new AttackgraphError("CONFLICT", `镜像工具与内置工具重名: ${descriptor.name}`);
    }
    if (seen.has(descriptor.name)) {
      throw new AttackgraphError("VALIDATION_ERROR", `镜像工具名重复: ${descriptor.name}`);
    }
    seen.add(descriptor.name);
    tools.push(
      tool({
        name: descriptor.name,
        description: descriptor.description,
        parameters: descriptor.inputSchema as never,
        execute: async (input) => JSON.stringify(await port.callBrokerTool(descriptor.name, input)),
      }),
    );
  }
  return tools;
}
