import { describe, expect, it } from "vitest";
import { mergeStreamAndItems, TurnCollector, toActivity } from "./agent-loop.js";

/**
 * Fixtures mirror the real SDK shapes, verified against
 * `@openai/agents-core@0.22.0`: a `reasoning_item_created` event carries a
 * `RunReasoningItem`, whose `rawItem` is a `protocol.ReasoningItem`. The
 * reasoning prose lives in `content[].text` / `rawContent[].text` — there is
 * no `summary` field and no per-token reasoning delta.
 */
const RUN_REASONING_ITEM = {
  type: "reasoning_item",
  rawItem: {
    type: "reasoning",
    id: "rs_1",
    content: [{ type: "input_text", text: "目标在 10.0.0.5，先探端口。" }],
    rawContent: [{ type: "reasoning_text", text: "目标在 10.0.0.5，先探端口。" }],
  },
};

const reasoningEvent = {
  type: "run_item_stream_event",
  name: "reasoning_item_created",
  item: RUN_REASONING_ITEM,
};

describe("toActivity reasoning", () => {
  it("turns a reasoning item into a thought activity", () => {
    expect(toActivity(reasoningEvent)).toEqual({
      kind: "thought_delta",
      text: "目标在 10.0.0.5，先探端口。",
    });
  });

  it("does not duplicate prose repeated across content and rawContent", () => {
    const activity = toActivity(reasoningEvent);
    const text = activity?.kind === "thought_delta" ? activity.text : "";
    // Both blocks hold the same sentence; it must appear exactly once.
    expect(text.split("先探端口")).toHaveLength(2);
  });

  it("reads a rawContent-only item", () => {
    expect(
      toActivity({
        type: "run_item_stream_event",
        name: "reasoning_item_created",
        item: {
          type: "reasoning_item",
          rawItem: {
            type: "reasoning",
            rawContent: [{ type: "reasoning_text", text: "只有原文推理" }],
          },
        },
      }),
    ).toEqual({ kind: "thought_delta", text: "只有原文推理" });
  });

  it("ignores a reasoning item with no text", () => {
    expect(
      toActivity({
        type: "run_item_stream_event",
        name: "reasoning_item_created",
        item: { type: "reasoning_item", rawItem: { type: "reasoning", content: [] } },
      }),
    ).toBeUndefined();
  });
});

describe("toActivity assistant output", () => {
  /** `message_output_created` payload: `RunMessageOutputItem`. */
  const messageItem = {
    type: "message_output_item",
    rawItem: {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "扫描完成，22 端口开放。" }],
    },
  };

  it("turns a finished assistant message into reply text", () => {
    // The reply arrives as a whole item, not as deltas: without this branch the
    // chat showed tool calls and never the model's answer.
    expect(
      toActivity({
        type: "run_item_stream_event",
        name: "message_output_created",
        item: messageItem,
      }),
    ).toEqual({ kind: "text_delta", text: "扫描完成，22 端口开放。" });
  });

  it("joins several text blocks and skips non-text ones", () => {
    expect(
      toActivity({
        type: "run_item_stream_event",
        name: "message_output_created",
        item: {
          type: "message_output_item",
          rawItem: {
            type: "message",
            role: "assistant",
            content: [
              { type: "output_text", text: "第一段" },
              { type: "image", image: "x" },
              { type: "output_text", text: "第二段" },
            ],
          },
        },
      }),
    ).toEqual({ kind: "text_delta", text: "第一段\n第二段" });
  });

  it("ignores an empty assistant message", () => {
    expect(
      toActivity({
        type: "run_item_stream_event",
        name: "message_output_created",
        item: {
          type: "message_output_item",
          rawItem: { type: "message", role: "assistant", content: [] },
        },
      }),
    ).toBeUndefined();
  });
});

describe("mergeStreamAndItems", () => {
  const streamed = {
    thoughts: ["流式推理"],
    toolCalls: [{ name: "shell", inputSummary: "id", outputSummary: "root" }],
    reply: "流式回复",
  };

  it("returns the streamed turn when history has nothing", () => {
    expect(mergeStreamAndItems(streamed, undefined)).toEqual(streamed);
  });

  it("keeps reasoning that only the item history carries", () => {
    // A provider may stream one paragraph and still record another in history;
    // dropping it would hide part of the model's output.
    const merged = mergeStreamAndItems(streamed, {
      thoughts: ["流式推理", "仅历史中的推理"],
      toolCalls: [],
      reply: "",
    });

    expect(merged.thoughts).toEqual(["流式推理", "仅历史中的推理"]);
    expect(merged.reply).toBe("流式回复");
  });

  it("prefers the richer tool-call list", () => {
    const merged = mergeStreamAndItems(streamed, {
      thoughts: [],
      toolCalls: [
        { name: "shell", inputSummary: "id", outputSummary: "root" },
        { name: "graph_add", inputSummary: "{}", outputSummary: "N1" },
      ],
      reply: "",
    });

    expect(merged.toolCalls).toHaveLength(2);
  });

  it("falls back to the item reply when the stream had none", () => {
    const merged = mergeStreamAndItems(
      { thoughts: [], toolCalls: [], reply: "" },
      { thoughts: [], toolCalls: [], reply: "历史回复" },
    );

    expect(merged.reply).toBe("历史回复");
  });
});

describe("TurnCollector reasoning", () => {
  it("keeps separate reasoning items as separate thoughts", () => {
    const collector = new TurnCollector();
    collector.recordThought("第一步：侦察");
    collector.endThought();
    collector.recordThought("第二步：验证");
    collector.endThought();

    expect(collector.snapshot("").thoughts).toEqual(["第一步：侦察", "第二步：验证"]);
  });

  it("appends streamed deltas into one paragraph", () => {
    const collector = new TurnCollector();
    collector.recordThought("先看");
    collector.recordThought("端口");
    collector.recordThought("再决定");

    expect(collector.snapshot("").thoughts).toEqual(["先看端口再决定"]);
  });

  it("starts a new thought after a tool call", () => {
    const collector = new TurnCollector();
    collector.recordThought("准备扫描");
    collector.recordToolStart("shell", { cmd: "nmap" });
    collector.recordThought("22 端口开放");

    expect(collector.snapshot("").thoughts).toEqual(["准备扫描", "22 端口开放"]);
  });
});
