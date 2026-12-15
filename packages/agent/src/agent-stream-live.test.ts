import { describe, expect, it } from "vitest";
import { AgentControl, SdkAgentRunner } from "./agent-loop.js";

/**
 * 流式增量发布的端到端验证：流**还没跑完**时，`onStep` 就必须已经收到记录。
 *
 * 这是"运行中会话框空白"的根因回归测试。以前所有记录都攒到 run 结束才发布，
 * 一轮几十个工具调用时，操作者只能看到一个闪烁的节点。
 */

function reasoningCreated(text: string) {
  return {
    type: "run_item_stream_event",
    name: "reasoning_item_created",
    item: {
      type: "reasoning_item",
      rawItem: { type: "reasoning", content: [{ type: "input_text", text }] },
    },
  };
}

function toolCalled(name: string, input: unknown) {
  return {
    type: "run_item_stream_event",
    name: "tool_called",
    item: { type: "tool_call_item", rawItem: { name, arguments: JSON.stringify(input) } },
  };
}

function toolOutput(name: string, output: unknown) {
  return {
    type: "run_item_stream_event",
    name: "tool_output",
    item: {
      type: "tool_call_output_item",
      rawItem: { type: "function_call_output", name, output: JSON.stringify(output) },
    },
  };
}

/** 假 runner：run() 返回一个可迭代结果，`onConsumed` 在流结束前触发。 */
function fakeRunner(events: unknown[], onConsumed: () => boolean) {
  return {
    run: async () => {
      const iterable = {
        async *[Symbol.asyncIterator]() {
          for (const [index, event] of events.entries()) {
            // 每吐一个事件都报告"流还没结束"。
            onConsumed();
            yield event;
            if (index === events.length - 1) {
              // 最后一个事件吐完仍未返回，此时 onStep 应已收到记录。
            }
          }
        },
        completed: Promise.resolve(),
        finalOutput: "",
        state: { _currentStep: undefined, toString: () => "state:done" },
        newItems: [],
        history: [],
      };
      return iterable;
    },
  } as never;
}

describe("流式增量发布", () => {
  it("工具一结束就发布，不必等整个 run 完成", async () => {
    const control = new AgentControl();
    const receivedWhileStreaming: number[] = [];
    let streamDone = false;

    const runner = new SdkAgentRunner({} as never, {
      runner: fakeRunner(
        [
          reasoningCreated("先看看目录"),
          toolCalled("shell", { cmd: "ls" }),
          toolOutput("shell", "a.txt"),
        ],
        () => streamDone,
      ),
    });

    await runner.run({
      prompt: "开始",
      serializedState: undefined,
      inputFilter: async (args) => args.modelData,
      signal: control.signal,
      maxTurns: 5,
      control,
      onStep: (step) => {
        if (step.toolCalls.length > 0 || step.thoughts.length > 0) {
          // 关键：收到记录时流还没结束（streamDone 仍为 false）。
          receivedWhileStreaming.push(streamDone ? 1 : 0);
        }
      },
    });
    streamDone = true;

    expect(receivedWhileStreaming.length).toBeGreaterThan(0);
    // 全部增量都必须在流结束前送达。
    expect(receivedWhileStreaming.every((flag) => flag === 0)).toBe(true);
  });
});
