import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Conversation } from "@attackgraph/agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { turnToConversationRecords } from "./turn-records.js";

/**
 * 端到端：用真实 SDK 事件结构，验证「模型输出 → turn → mailbox」不丢内容。
 *
 * 这不是单元测试的重复：它把 `toActivity`（真实 SDK 事件形态）、`TurnCollector`
 * 与 `turnToConversationRecords` 串起来，确认会话框最终能看到推理、工具调用和文本。
 */

let dir: string;
let conversation: Conversation;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-turn-e2e-"));
  conversation = new Conversation({ dir });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("turn → mailbox end to end", () => {
  it("records reasoning, a tool call and the reply from one turn", async () => {
    // 一轮完整输出：推理 → 工具调用/结果 → 最终文本。
    const turn = {
      thoughts: ["目标在 10.0.0.5，先探测端口。"],
      toolCalls: [
        {
          name: "shell",
          inputSummary: '{"cmd":"nmap -p-"}',
          outputSummary: "22/open 80/open",
        },
      ],
      reply: "扫描完成：22 与 80 端口开放。",
    };

    const records = turnToConversationRecords(turn, {
      agentId: "composer",
      agentName: "composer",
      chain: "composer",
      role: "composer",
      turnId: "turn-1",
    });
    for (const record of records) await conversation.append(record);

    const history = await conversation.stream();

    // 三条都要在，缺一条就是"输出没展示"。
    expect(history.map((message) => message.kind)).toEqual(["thought", "tool", "output"]);
    expect(history[0]?.body).toContain("先探测端口");
    expect(history[1]?.body).toContain("shell");
    expect(history[2]?.body).toBe("扫描完成：22 与 80 端口开放。");
    // 同一 turnId，UI 才能把它们折叠成一条回复。
    expect(new Set(history.map((message) => message.turnId)).size).toBe(1);
  });

  it("keeps a long reasoning trace complete across chunks", async () => {
    const thought = "分析过程。".repeat(3000);
    const records = turnToConversationRecords(
      { thoughts: [thought], toolCalls: [], reply: "完成" },
      { agentId: "composer", agentName: "composer", chain: "composer", turnId: "turn-2" },
    );
    for (const record of records) await conversation.append(record);

    const history = await conversation.stream();
    const reasoning = history
      .filter((message) => message.kind === "thought")
      .map((message) => message.body)
      .join("");

    expect(reasoning).toBe(thought);
    expect(history.some((message) => message.kind === "output")).toBe(true);
  });

  it("records tool-only turns so the conversation never goes silent", async () => {
    const records = turnToConversationRecords(
      {
        thoughts: ["先建节点"],
        toolCalls: [{ name: "graph_add", inputSummary: '{"title":"侦察"}', outputSummary: "N1" }],
        reply: "",
      },
      { agentId: "composer", agentName: "composer", chain: "composer", turnId: "turn-3" },
    );
    for (const record of records) await conversation.append(record);

    const history = await conversation.stream();
    expect(history.map((message) => message.kind)).toEqual(["thought", "tool"]);
  });

  it("delivers process records to the operator view but never to an agent prompt", async () => {
    const records = turnToConversationRecords(
      { thoughts: ["推理"], toolCalls: [], reply: "答复" },
      { agentId: "composer", agentName: "composer", chain: "composer", turnId: "turn-4" },
    );
    for (const record of records) await conversation.append(record);

    const pending = await conversation.pendingFor({ id: "composer", chain: "composer" });
    // 推理不能被 agent 自己读回去（否则会递归），但历史里必须看得到。
    expect(pending.entries).toEqual([]);
    expect((await conversation.stream()).length).toBeGreaterThan(0);
  });
});
