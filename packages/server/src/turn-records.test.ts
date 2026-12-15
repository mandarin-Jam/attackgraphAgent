import { describe, expect, it } from "vitest";
import {
  chunkThought,
  citedNodeRefs,
  formatToolBody,
  turnToConversationRecords,
} from "./turn-records.js";

const TURN = {
  thoughts: ["先确认目标端口", "再挑一个低成本入口"],
  toolCalls: [
    { name: "shell", inputSummary: '{"cmd":"nmap -p-"}', outputSummary: "22/open 80/open" },
    { name: "graph_add", inputSummary: '{"title":"侦察"}', outputSummary: "N1" },
  ],
  reply: "已完成端口扫描",
};

const OPTIONS = {
  agentId: "composer",
  agentName: "composer",
  chain: "composer",
  role: "composer" as const,
};

describe("turnToConversationRecords", () => {
  it("drops a reply that only echoes the tool call", () => {
    const echo = {
      thoughts: [],
      toolCalls: [{ name: "exec_command", inputSummary: '{"command":"ls"}', outputSummary: "" }],
      reply: '`exec_command`\n输入：{"command":"ls"}',
    };
    const records = turnToConversationRecords(echo, OPTIONS);
    // 工具回显不是答复：只留 tool 记录，不写 output。
    expect(records.map((record) => record.kind)).toEqual(["tool"]);
  });

  it("keeps a real answer that merely mentions a tool", () => {
    const answer = {
      thoughts: [],
      toolCalls: [{ name: "shell", inputSummary: "ls", outputSummary: "a.txt" }],
      reply: "目录里只有 a.txt，未发现敏感文件。",
    };
    const records = turnToConversationRecords(answer, OPTIONS);
    expect(records.map((record) => record.kind)).toEqual(["tool", "output"]);
  });

  it("binds the reply to the node refs it cites", () => {
    const turn = {
      thoughts: [],
      toolCalls: [],
      reply: "端口扫描已完成（composer/A1），下一步验证 composer/V2。",
    };
    const records = turnToConversationRecords(turn, OPTIONS);
    expect(records.at(-1)?.refs).toEqual(["composer/A1", "composer/V2"]);
  });

  it("drops citations outside the task's chains", () => {
    expect(
      citedNodeRefs("composer/A1 与 other/B1", (_ref, chain) =>
        chain === "composer" ? "composer/A1" : undefined,
      ),
    ).toEqual(["composer/A1"]);
  });

  it("writes reasoning, then tools, then the text output", () => {
    const records = turnToConversationRecords(TURN, OPTIONS);

    expect(records.map((record) => record.kind)).toEqual([
      "thought",
      "thought",
      "tool",
      "tool",
      "output",
    ]);
  });

  it("addresses display-only records to the operator", () => {
    const records = turnToConversationRecords(TURN, OPTIONS).filter(
      (record) => record.kind === "thought" || record.kind === "tool",
    );

    for (const record of records) {
      expect(record.from).toBe("composer");
      // 展示记录的唯一读者是操作者；没有 agent 会被投递到它们。
      expect(record.to).toBe("user");
    }
  });

  it("addresses the reply to the operator", () => {
    const reply = turnToConversationRecords(TURN, OPTIONS).find(
      (record) => record.kind === "output",
    );

    expect(reply?.to).toBe("user");
    expect(reply?.body).toBe("已完成端口扫描");
  });

  it("puts the tool name on the first line of a tool record", () => {
    const tools = turnToConversationRecords(TURN, OPTIONS).filter(
      (record) => record.kind === "tool",
    );

    expect(tools[0]?.body.split("\n")[0]).toBe("`shell`");
    expect(tools[0]?.body).toContain("输入：");
    expect(tools[0]?.body).toContain("输出：");
  });

  it("always records the reply — no output is ever suppressed", () => {
    // 即使 agent 另外用 communicate 说过话，模型输出也必须进会话。
    const records = turnToConversationRecords(TURN, OPTIONS);

    const reply = records.find((record) => record.kind === "output");
    expect(reply?.body).toBe("已完成端口扫描");
    expect(records).toHaveLength(5);
  });

  it("produces no record for an empty turn", () => {
    const records = turnToConversationRecords(
      { thoughts: [], toolCalls: [], reply: "   " },
      OPTIONS,
    );

    expect(records).toEqual([]);
  });

  it("drops blank thoughts rather than writing empty bodies", () => {
    const records = turnToConversationRecords(
      { thoughts: ["", "  "], toolCalls: [], reply: "有内容" },
      OPTIONS,
    );

    expect(records.map((record) => record.kind)).toEqual(["output"]);
  });

  it("splits an oversized thought across records instead of truncating it", () => {
    const thought = "长".repeat(20000);
    const records = turnToConversationRecords(
      { thoughts: [thought], toolCalls: [], reply: "" },
      OPTIONS,
    );

    // Chunked, not clipped: the whole reasoning survives across records.
    expect(records.length).toBeGreaterThan(1);
    expect(records.map((record) => record.body).join("")).toBe(thought);
    for (const record of records) expect(record.body.length).toBeLessThanOrEqual(8000);
  });

  it("omits input and output lines for an empty call", () => {
    expect(formatToolBody({ name: "shell", inputSummary: "", outputSummary: "" })).toBe("`shell`");
  });
});

describe("chunkThought", () => {
  it("returns one chunk for a short thought", () => {
    expect(chunkThought("  短推理  ")).toEqual(["短推理"]);
  });

  it("returns nothing for a blank thought", () => {
    expect(chunkThought("   \n  ")).toEqual([]);
  });

  it("keeps a long thought whole instead of truncating it", () => {
    const long = "推理".repeat(9000);
    const chunks = chunkThought(long);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(long);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(8000);
  });

  it("prefers a paragraph boundary when splitting", () => {
    const first = "甲".repeat(5000);
    const second = "乙".repeat(5000);
    const chunks = chunkThought(`${first}\n\n${second}`);

    expect(chunks).toEqual([first, second]);
  });

  it("ties a turn's process records and reply to one turnId", () => {
    const records = turnToConversationRecords(TURN, OPTIONS);
    const ids = new Set(records.map((record) => record.turnId));

    // 一轮的所有记录共享 turnId，UI 据此把过程折叠到回复下。
    expect(ids.size).toBe(1);
    expect([...ids][0]).toBeTruthy();
  });

  it("keeps distinct turns apart", () => {
    const first = turnToConversationRecords(TURN, OPTIONS);
    const second = turnToConversationRecords(TURN, OPTIONS);

    expect(first[0]?.turnId).not.toBe(second[0]?.turnId);
  });

  it("honours an explicitly supplied turnId", () => {
    const records = turnToConversationRecords(TURN, { ...OPTIONS, turnId: "fixed-turn" });

    expect(records.every((record) => record.turnId === "fixed-turn")).toBe(true);
  });

  it("writes every chunk of a long thought as its own record", () => {
    const records = turnToConversationRecords(
      { thoughts: ["推".repeat(9000)], toolCalls: [], reply: "" },
      OPTIONS,
    );

    expect(records.length).toBeGreaterThan(1);
    expect(records.every((record) => record.kind === "thought")).toBe(true);
    expect(records.map((record) => record.body).join("")).toBe("推".repeat(9000));
  });
});
