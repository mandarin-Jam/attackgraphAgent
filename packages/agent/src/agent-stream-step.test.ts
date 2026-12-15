import { describe, expect, it } from "vitest";
import { TurnCollector } from "./agent-loop.js";

/**
 * 流式增量发布：一轮 run 可能跑几十个工具，记录必须边跑边写，
 * 否则会话框在整轮结束前一直是空的。
 */
describe("TurnCollector 增量发布", () => {
  it("drainSince 只返回上次之后的新记录", () => {
    const collector = new TurnCollector();
    let cursor = collector.cursor;

    collector.recordThought("第一段推理");
    collector.endThought();
    let step = collector.drainSince(cursor);
    expect(step.thoughts).toEqual(["第一段推理"]);
    cursor = collector.cursor;

    collector.recordToolStart("shell", { cmd: "ls" });
    collector.recordToolEnd("shell", "a.txt");
    step = collector.drainSince(cursor);
    expect(step.thoughts).toEqual([]);
    expect(step.toolCalls).toEqual([
      { name: "shell", inputSummary: '{"cmd":"ls"}', outputSummary: "a.txt" },
    ]);
    cursor = collector.cursor;

    // 没有新内容时不应产生重复。
    expect(collector.drainSince(cursor)).toEqual({ thoughts: [], toolCalls: [], reply: "" });
  });

  it("正在流式追加的推理段落先不发布", () => {
    const collector = new TurnCollector();
    const cursor = collector.cursor;
    collector.recordThought("这句话还没写完");
    // 段落未闭合：此时发布会让读者看到半句话。
    expect(collector.drainSince(cursor).thoughts).toEqual([]);

    collector.endThought();
    expect(collector.drainSince(cursor).thoughts).toEqual(["这句话还没写完"]);
  });

  it("工具调用按开始顺序发布，输出补齐后可见", () => {
    const collector = new TurnCollector();
    const cursor = collector.cursor;
    collector.recordToolStart("graph_add", { title: "A" });
    collector.recordToolStart("graph_add", { title: "B" });
    collector.recordToolEnd("graph_add", "N1");
    collector.recordToolEnd("graph_add", "N2");

    const step = collector.drainSince(cursor);
    expect(step.toolCalls.map((call) => call.name)).toEqual(["graph_add", "graph_add"]);
    // 同名工具连续调用：输出必须按 FIFO 回到各自的调用上。
    expect(step.toolCalls.map((call) => call.outputSummary)).toEqual(["N1", "N2"]);
  });
});
