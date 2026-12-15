import { describe, expect, it } from "vitest";
import { type AgentActivity, TurnCollector, toActivity } from "./agent-loop.js";

/**
 * 用 SDK 的**真实事件类**验证抽取，而不是手写对象形状。
 *
 * 手写夹具只能证明"我以为的结构"；这里 new 出真正的
 * `RunItemStreamEvent` / `RunReasoningItem` / `RunMessageOutputItem`，
 * 确认 SDK 实际发出的事件能被 `toActivity` 解析。
 */

/** Minimal agent stub: these item classes only read `name` off it. */
const AGENT = { name: "composer" } as never;

describe("real SDK events", () => {
  it("parses a real reasoning item event", async () => {
    const { RunItemStreamEvent } = await import("@openai/agents");
    const { RunReasoningItem } = await import("@openai/agents");

    const item = new RunReasoningItem(
      {
        type: "reasoning",
        content: [{ type: "input_text", text: "真实推理：先探测端口。" }],
      } as never,
      AGENT,
    );
    const event = new RunItemStreamEvent("reasoning_item_created", item as never);

    const activity = toActivity(event);

    expect(activity?.kind).toBe("thought_delta");
    expect(activity?.kind === "thought_delta" ? activity.text : "").toContain("先探测端口");
  });

  it("parses a real assistant message item event", async () => {
    const { RunItemStreamEvent, RunMessageOutputItem } = await import("@openai/agents");

    const item = new RunMessageOutputItem(
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "真实输出：扫描完成。" }],
      } as never,
      AGENT,
    );
    const event = new RunItemStreamEvent("message_output_created", item as never);

    const activity = toActivity(event);

    expect(activity).toEqual({ kind: "text_delta", text: "真实输出：扫描完成。" });
  });

  it("collects a full turn from real events", async () => {
    const { RunItemStreamEvent, RunMessageOutputItem, RunReasoningItem } = await import(
      "@openai/agents"
    );

    const reasoning = new RunReasoningItem(
      { type: "reasoning", content: [{ type: "input_text", text: "先看端口" }] } as never,
      AGENT,
    );
    const message = new RunMessageOutputItem(
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "完成" }],
      } as never,
      AGENT,
    );

    const events = [
      new RunItemStreamEvent("reasoning_item_created", reasoning as never),
      new RunItemStreamEvent("message_output_created", message as never),
    ];

    const collector = new TurnCollector();
    let reply = "";
    for (const event of events) {
      const activity: AgentActivity | undefined = toActivity(event);
      if (activity === undefined) continue;
      if (activity.kind === "thought_delta") collector.recordThought(activity.text);
      else if (activity.kind === "text_delta") reply += activity.text;
    }

    const turn = collector.snapshot(reply);
    expect(turn.thoughts).toEqual(["先看端口"]);
    expect(turn.reply).toBe("完成");
  });
});
