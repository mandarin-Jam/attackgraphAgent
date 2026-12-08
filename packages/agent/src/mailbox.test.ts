import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Mailbox } from "./mailbox.js";

let dir: string;
let mailbox: Mailbox;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-mailbox-"));
  mailbox = new Mailbox({ dir });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("Mailbox", () => {
  it("normalizes legacy proxy lines to the operator participant on read", async () => {
    const legacy = {
      id: "legacy-1",
      seq: 1,
      from: "user-proxy",
      fromName: "用户通信代理",
      fromRole: "proxy",
      fromChain: "",
      to: "root",
      toName: "root",
      toChain: "root",
      kind: "request",
      body: "旧消息",
      refs: [],
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const reply = {
      ...legacy,
      id: "legacy-2",
      seq: 2,
      from: "root",
      fromRole: "composer",
      to: "user-proxy",
      toName: "用户通信代理",
      body: "旧回复",
    };
    await writeFile(
      mailbox.logPath,
      `${JSON.stringify(legacy)}\n${JSON.stringify(reply)}\n`,
      "utf8",
    );

    const { messages } = await mailbox.readAll();
    expect(messages[0]).toMatchObject({ from: "user", to: "root", body: "旧消息" });
    expect(messages[0]?.fromRole).toBeUndefined();
    expect(messages[1]).toMatchObject({ from: "root", to: "user", body: "旧回复" });
  });

  it("assigns monotonic seq numbers", async () => {
    const first = await mailbox.append({ from: "sub-1", to: "root", kind: "inform", body: "完成" });
    const second = await mailbox.append({
      from: "sub-2",
      to: "root",
      kind: "inform",
      body: "完成",
    });
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
  });

  it("returns only unread messages addressed to the agent", async () => {
    await mailbox.append({ from: "sub-1", to: "root", kind: "inform", body: "A 完成" });
    await mailbox.append({ from: "sub-2", to: "root", kind: "request", body: "需要 X" });
    await mailbox.append({ from: "root", to: "sub-2", kind: "reply", body: "这是 X" });

    const forRoot = await mailbox.pendingFor("root");
    expect(forRoot.messages.map((message) => message.body)).toEqual(["A 完成", "需要 X"]);

    const forSub2 = await mailbox.pendingFor("sub-2");
    expect(forSub2.messages.map((message) => message.body)).toEqual(["这是 X"]);
  });

  it("does not resend acknowledged messages", async () => {
    const first = await mailbox.append({
      from: "sub-1",
      to: "root",
      kind: "inform",
      body: "完成",
    });
    const before = await mailbox.pendingFor("root");
    expect(before.messages).toHaveLength(1);

    await mailbox.acknowledge("root", first.seq);
    const after = await mailbox.pendingFor("root");
    expect(after.messages).toEqual([]);
  });

  it("never moves a cursor backwards", async () => {
    await mailbox.append({ from: "sub-1", to: "root", kind: "inform", body: "一" });
    const second = await mailbox.append({
      from: "sub-2",
      to: "root",
      kind: "inform",
      body: "二",
    });
    await mailbox.acknowledge("root", second.seq);
    await mailbox.acknowledge("root", 1);
    const cursors = await mailbox.readCursors();
    expect(cursors.root).toBe(second.seq);
  });

  it("skips corrupted lines instead of throwing", async () => {
    await writeFile(
      join(dir, "mailbox.jsonl"),
      [
        JSON.stringify({
          id: "a",
          seq: 1,
          from: "sub-1",
          to: "root",
          kind: "inform",
          body: "好",
          refs: [],
          createdAt: "2026-12-01T00:00:00.000Z",
        }),
        "{ not json",
        JSON.stringify({ id: "b", seq: 2, from: "sub-2", to: "root", kind: "bogus", body: "x" }),
        JSON.stringify({
          id: "c",
          seq: 3,
          from: "sub-2",
          to: "root",
          kind: "inform",
          body: "也好",
          refs: [],
          createdAt: "2026-12-01T00:00:00.000Z",
        }),
      ].join("\n"),
      "utf8",
    );

    const pending = await mailbox.pendingFor("root");
    expect(pending.corrupted).toBe(2);
    expect(pending.messages.map((message) => message.body)).toEqual(["好", "也好"]);
  });

  it("keeps the conversation history for the chat panel", async () => {
    await mailbox.append({ from: "user", to: "root", kind: "request", body: "检查越权" });
    await mailbox.append({ from: "root", to: "user", kind: "reply", body: "已安排" });
    await mailbox.append({ from: "sub-1", to: "root", kind: "inform", body: "无越权" });

    const history = await mailbox.history("user");
    expect(history).toHaveLength(2);
  });

  it("keeps a caller-supplied message id", async () => {
    const message = await mailbox.append({
      id: "m-fixed",
      from: "root",
      to: "sub-1",
      kind: "request",
      body: "检查",
    });
    expect(message.id).toBe("m-fixed");
  });

  it("matches chain-addressed messages and never echoes the sender", async () => {
    await mailbox.append({
      from: "root",
      to: "root.recon",
      toChain: "root.recon",
      kind: "request",
      body: "按 chain 投递",
    });
    await mailbox.append({ from: "sub-1", to: "sub-1", kind: "inform", body: "自说自话" });

    const pending = await mailbox.pendingFor({ id: "sub-1", chain: "root.recon" });
    expect(pending.messages.map((message) => message.body)).toEqual(["按 chain 投递"]);
  });

  it("tracks orphan delivery with an independent cursor", async () => {
    await mailbox.append({
      from: "sub-2",
      to: "sub-1",
      toChain: "root.recon",
      kind: "request",
      body: "子 agent 已结束",
    });
    await mailbox.append({
      from: "root",
      to: "user",
      toChain: "",
      kind: "inform",
      body: "给操作者",
    });

    const active = await mailbox.pendingOrphans("root", () => true);
    expect(active.messages).toEqual([]);

    const orphans = await mailbox.pendingOrphans("root", () => false);
    expect(orphans.messages.map((message) => message.body)).toEqual(["子 agent 已结束"]);

    const last = orphans.messages[0];
    await mailbox.acknowledgeOrphans("root", last?.seq ?? 0);
    expect((await mailbox.pendingOrphans("root", () => false)).messages).toEqual([]);
  });

  it("does not orphan a message the target already acknowledged", async () => {
    const message = await mailbox.append({
      from: "sub-2",
      to: "sub-1",
      toChain: "root.recon",
      kind: "request",
      body: "已被子 agent 处理",
    });
    await mailbox.acknowledge("sub-1", message.seq);

    expect((await mailbox.pendingOrphans("root", () => false)).messages).toEqual([]);
  });

  it("acknowledgeAll marks everything read", async () => {
    await mailbox.append({ from: "sub-1", to: "root", kind: "inform", body: "一" });
    await mailbox.append({ from: "sub-2", to: "root", kind: "inform", body: "二" });
    const seq = await mailbox.acknowledgeAll("root");
    expect(seq).toBe(2);
    expect((await mailbox.pendingFor("root")).messages).toEqual([]);
  });
});
