import { describe, expect, it } from "vitest";
import { AgentControl, type AgentTurn, SdkAgentRunner } from "./agent-loop.js";

/**
 * 文本发布的两条硬要求：
 *
 * 1. `message_output_created` 带着整条消息，而 `output_text_delta` 已经逐块发过
 *    同样的文本 —— 两者都追加就会让答复重复两遍。
 * 2. 一轮 run 可能连着调很多工具，答案不能因为每个 token 都发一次而碎成一堆气泡。
 */

/** 造一个可迭代的假流结果；`onDrain` 在流结束后触发。 */
function fakeRunner(events: unknown[]) {
  return {
    run: async () => ({
      async *[Symbol.asyncIterator]() {
        for (const event of events) yield event;
      },
      completed: Promise.resolve(),
      finalOutput: "",
      state: { _currentStep: undefined, toString: () => "state:done" },
      newItems: [],
      history: [],
    }),
  } as never;
}

function textDelta(delta: string) {
  return { type: "raw_model_stream_event", data: { type: "output_text_delta", delta } };
}

function wholeMessage(text: string) {
  return {
    type: "run_item_stream_event",
    name: "message_output_created",
    item: {
      type: "message_output_item",
      rawItem: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
    },
  };
}

function toolCalled(name: string) {
  return {
    type: "run_item_stream_event",
    name: "tool_called",
    item: { type: "tool_call_item", rawItem: { name, arguments: "{}" } },
  };
}

async function runWith(events: unknown[]): Promise<AgentTurn[]> {
  const control = new AgentControl();
  const runner = new SdkAgentRunner({} as never, { runner: fakeRunner(events) });
  const turns: AgentTurn[] = [];
  await runner.run({
    prompt: "开始",
    serializedState: undefined,
    inputFilter: async (args) => args.modelData,
    signal: control.signal,
    maxTurns: 3,
    control,
    onStep: (turn) => turns.push(turn),
  });
  return turns;
}

describe("答复文本不重复", () => {
  it("delta 与整条消息同时出现时，文本只出现一次", async () => {
    const turns = await runWith([
      textDelta("扫描完成："),
      textDelta("22 与 80 端口开放。"),
      wholeMessage("扫描完成：22 与 80 端口开放。"),
    ]);

    const replies = turns.map((turn) => turn.reply).join("");
    console.log("拼接后答复:", JSON.stringify(replies));
    // 只能出现一次。
    expect(replies.match(/扫描完成/g)?.length).toBe(1);
    expect(replies).toContain("22 与 80 端口开放");
  });

  it("只有整条消息（无 delta）时仍能拿到文本", async () => {
    // 不支持流式的 provider 走这条路。
    const turns = await runWith([wholeMessage("直接给出的答复")]);
    const replies = turns.map((turn) => turn.reply).join("");
    console.log("兜底答复:", JSON.stringify(replies));
    expect(replies).toContain("直接给出的答复");
  });

  it("工具调用把上一条答案作为一整段发出，而不是逐 token", async () => {
    const turns = await runWith([
      textDelta("先做一件事。"),
      toolCalled("shell"),
      textDelta("再补充一句。"),
      toolCalled("shell"),
    ]);

    // 每个工具调用前的那段话各发一次，不会碎成多段。
    const replies = turns.map((turn) => turn.reply).filter((text) => text !== "");
    console.log("分段答复:", JSON.stringify(replies));
    expect(replies).toEqual(["先做一件事。", "再补充一句。"]);
  });
});
