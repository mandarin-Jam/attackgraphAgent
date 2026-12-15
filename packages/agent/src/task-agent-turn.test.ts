import { EventLog, projectEvents } from "@attackgraph/core";
import {
  type Model,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  Usage,
} from "@openai/agents";
import { describe, expect, it } from "vitest";
import type { AgentTurn } from "./agent-loop.js";
import type { GraphToolStore } from "./graph-tools.js";
import type { TaskAgentExecutionContext } from "./multi-agent.js";
import { LoopTaskAgentExecutor } from "./task-agent-executor.js";

/**
 * 子 agent（task agent）的输出必须能交出来。
 *
 * 之前 `LoopTaskAgentExecutor` 没把 `onTurn` 传给 `SingleAgentLoop`，于是会话框
 * 里只有 composer 一家的记录——操作者看不到别的 agent 在做什么。
 */

class MemoryGraphStore implements GraphToolStore {
  readonly chain: string;
  readonly agent: string;
  private readonly log: EventLog;

  constructor(chain: string, agent: string) {
    this.chain = chain;
    this.agent = agent;
    this.log = new EventLog({ chain, agent });
  }

  projection() {
    return projectEvents(this.log.getEvents(), { chain: this.chain, agent: this.agent });
  }

  async append(inputs: Parameters<EventLog["append"]>[0]) {
    const result = this.log.append(inputs);
    return { revision: result.revision, duplicates: result.duplicates };
  }
}

/** 直接给一段文本的假模型；不需要工具调用。 */
class TextModel implements Model {
  constructor(private readonly text: string) {}

  async getResponse(_request: ModelRequest): Promise<ModelResponse> {
    return {
      usage: new Usage({ requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 }),
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: this.text }],
        },
      ],
    };
  }

  // @ts-expect-error 脚本化的协议事件只满足运行时形态。
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<{ type: string }> {
    await this.getResponse(request);
    yield { type: "response_started" };
    yield { type: "output_text_delta", delta: this.text } as { type: string };
    yield { type: "response_done" };
  }
}

function providerOf(text: string): ModelProvider {
  return { getModel: () => new TextModel(text) as unknown as Model };
}

function contextOf(id: string, agent: string, chain: string): TaskAgentExecutionContext {
  return {
    id,
    agent,
    chain,
    task: "做一件事",
    parent: { id: "composer", chain: "composer" },
  } as unknown as TaskAgentExecutionContext;
}

describe("task agent 的回合输出", () => {
  it("onTurn 会带上该 agent 的身份被调用", async () => {
    const received: { id: string; agent: string; chain: string; turn: AgentTurn }[] = [];

    const executor = new LoopTaskAgentExecutor({
      task: { targets: ["https://example.com"] },
      model: "fake-model",
      modelProvider: providerOf("子 agent 的答复"),
      storeFor: (context) => new MemoryGraphStore(context.chain, context.agent),
      onTurn: (context, turn) =>
        received.push({ id: context.id, agent: context.agent, chain: context.chain, turn }),
    });

    const outcome = await executor.run(contextOf("agent-00001", "recon", "recon-1"));

    expect(outcome.status).toBe("completed");
    // 关键：子 agent 有输出，且身份是它自己而不是 composer。
    expect(received.length).toBeGreaterThan(0);
    expect(received[0]?.id).toBe("agent-00001");
    expect(received[0]?.agent).toBe("recon");
    expect(received[0]?.chain).toBe("recon-1");
    const text = received.map((entry) => entry.turn.reply).join("");
    expect(text).toContain("子 agent 的答复");
  });

  it("没有 onTurn 时照常完成运行", async () => {
    const executor = new LoopTaskAgentExecutor({
      task: { targets: ["https://example.com"] },
      model: "fake-model",
      modelProvider: providerOf("完成"),
      storeFor: (context) => new MemoryGraphStore(context.chain, context.agent),
    });

    const outcome = await executor.run(contextOf("agent-00002", "scanner", "scanner-1"));

    expect(outcome.status).toBe("completed");
  });
});
