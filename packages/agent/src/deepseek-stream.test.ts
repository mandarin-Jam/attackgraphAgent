import { describe, expect, it } from "vitest";
import { toActivity } from "./agent-loop.js";

/**
 * DeepSeek（Chat Completions）的真实流形态。
 *
 * 这是"只有工具输出、没有推理和文本"的根因回归测试。真实抓包结果：
 * - 推理在 `{ type: "model", event: { choices: [{ delta: { reasoning_content } }] } }`
 *   里逐块增量输出，`content` 同时为 null；
 * - 整个流**从不**发 `reasoning_item_created`，所以推理段落没有"完成"信号；
 * - 文本是 `output_text_delta`，并在最后补一个 `message_output_created`。
 */

/** 一个 Chat Completions 原始 chunk，形态与 DeepSeek 返回一致。 */
function chatChunk(delta: { reasoning_content?: string | null; content?: string | null }) {
  return {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      providerData: { rawModelEventSource: "openai-chat-completions" },
      event: {
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: null }],
      },
    },
  };
}

describe("DeepSeek reasoning_content 识别", () => {
  it("从 Chat Completions chunk 中取出推理", () => {
    const activity = toActivity(chatChunk({ reasoning_content: "先看目录", content: null }));
    expect(activity).toEqual({ kind: "thought_delta", text: "先看目录" });
  });

  it("多个 choice 的推理会被拼接", () => {
    const activity = toActivity({
      type: "raw_model_stream_event",
      data: {
        type: "model",
        event: {
          choices: [{ delta: { reasoning_content: "甲" } }, { delta: { reasoning_content: "乙" } }],
        },
      },
    });
    expect(activity).toEqual({ kind: "thought_delta", text: "甲乙" });
  });

  it("空的 reasoning_content 不产生记录", () => {
    // DeepSeek 第一块通常就是空字符串，不能因此产生空思路。
    expect(toActivity(chatChunk({ reasoning_content: "", content: null }))).toBeUndefined();
  });

  it("纯 content chunk 不被当成推理", () => {
    const activity = toActivity(chatChunk({ content: "结论是 9.9 大" }));
    // 文本走 output_text_delta 通道，chunk 里不应被误判成推理。
    expect(activity).toBeUndefined();
  });
});

describe("标准事件仍然工作", () => {
  it("output_text_delta 转成 text_delta", () => {
    const activity = toActivity({
      type: "raw_model_stream_event",
      data: { type: "output_text_delta", delta: "你好" },
    });
    expect(activity).toEqual({ kind: "text_delta", text: "你好" });
  });

  it("reasoning_item_created 从 content 取推理", () => {
    const activity = toActivity({
      type: "run_item_stream_event",
      name: "reasoning_item_created",
      item: {
        type: "reasoning_item",
        rawItem: { type: "reasoning", content: [{ type: "input_text", text: "标准推理" }] },
      },
    });
    expect(activity).toEqual({ kind: "thought_delta", text: "标准推理" });
  });

  it("message_output_created 取出文本", () => {
    const activity = toActivity({
      type: "run_item_stream_event",
      name: "message_output_created",
      item: {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "最终答复" }],
        },
      },
    });
    expect(activity).toEqual({ kind: "text_delta", text: "最终答复" });
  });
});
