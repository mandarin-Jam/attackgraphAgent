import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Conversation } from "./conversation.js";

let dir: string;
let conversation: Conversation;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-conversation-"));
  conversation = new Conversation({ dir });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("Conversation", () => {
  it("assigns monotonic seq numbers", async () => {
    const first = await conversation.append({
      from: "sub-1",
      to: "composer",
      kind: "message",
      body: "完成",
    });
    const second = await conversation.append({
      from: "sub-2",
      to: "composer",
      kind: "message",
      body: "完成",
    });

    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
  });

  it("reports the newest message as the head, also after reopening the log", async () => {
    expect(await conversation.head()).toBeUndefined();
    const first = await conversation.append({
      from: "composer",
      to: "user",
      kind: "output",
      body: "开始侦察",
    });
    expect(await conversation.head()).toEqual({ messageId: first.id, seq: 1 });

    const second = await conversation.append({
      from: "composer",
      to: "user",
      kind: "tool",
      body: "`shell`",
    });
    expect((await conversation.head())?.messageId).toBe(second.id);

    const reopened = new Conversation({ dir });
    expect(await reopened.head()).toEqual({ messageId: second.id, seq: 2 });
  });

  it("streams every record for the operator, including display-only kinds", async () => {
    await conversation.append({ from: "user", to: "group", kind: "message", body: "开始" });
    await conversation.append({ from: "composer", to: "user", kind: "thought", body: "先侦察" });
    await conversation.append({ from: "composer", to: "user", kind: "tool", body: "`shell`" });
    await conversation.append({ from: "composer", to: "user", kind: "output", body: "完成" });

    const stream = await conversation.stream();

    // 会话框要看到全部四类，缺一类就是"输出没展示"。
    expect(stream.map((entry) => entry.kind)).toEqual(["message", "thought", "tool", "output"]);
  });

  it("never delivers display-only records to an agent", async () => {
    await conversation.append({
      from: "composer",
      to: "user",
      kind: "thought",
      body: "我的推理",
    });
    await conversation.append({
      from: "composer",
      to: "user",
      kind: "tool",
      body: "`shell`",
    });

    const pending = await conversation.pendingFor({ id: "composer", chain: "composer" });

    // 推理/工具是给操作者看的，agent 读回去会把自己的推理当成他人消息。
    expect(pending.entries).toEqual([]);
  });

  it("delivers agent-to-agent messages and advances the cursor", async () => {
    const sent = await conversation.append({
      from: "sub-1",
      to: "composer",
      kind: "message",
      body: "需要 X",
    });

    const before = await conversation.pendingFor({ id: "composer", chain: "composer" });
    expect(before.entries.map((entry) => entry.id)).toEqual([sent.id]);

    await conversation.acknowledge("composer", sent.seq);
    const after = await conversation.pendingFor({ id: "composer", chain: "composer" });
    expect(after.entries).toEqual([]);
  });

  it("delivers a room-wide message to every active agent", async () => {
    await conversation.append({
      from: "user",
      to: "group",
      kind: "message",
      body: "全体注意",
      broadcast: true,
    });

    const forComposer = await conversation.pendingFor({ id: "composer", chain: "composer" });
    const forSub = await conversation.pendingFor({ id: "sub-1", chain: "recon-1" });

    expect(forComposer.entries).toHaveLength(1);
    expect(forSub.entries).toHaveLength(1);
  });

  it("does not echo a participant's own message back", async () => {
    await conversation.append({
      from: "composer",
      to: "sub-1",
      kind: "output",
      body: "这是 X",
    });

    const pending = await conversation.pendingFor({ id: "composer", chain: "composer" });
    expect(pending.entries).toEqual([]);
  });

  it("does not move a cursor backwards", async () => {
    await conversation.append({ from: "sub-1", to: "composer", kind: "message", body: "一" });
    const second = await conversation.append({
      from: "sub-2",
      to: "composer",
      kind: "message",
      body: "二",
    });
    await conversation.acknowledge("composer", second.seq);
    await conversation.acknowledge("composer", 1);

    const cursors = await conversation.readCursors();
    expect(cursors.composer).toBe(second.seq);
  });

  it("skips corrupted lines instead of throwing", async () => {
    await writeFile(conversation.logPath, '{"broken":\n', "utf8");

    const read = await conversation.readAll();
    expect(read.entries).toEqual([]);
    expect(read.corrupted).toBe(1);
  });
});

describe("legacy mailbox import", () => {
  it("rewrites a pre-migration log into conversation records", async () => {
    // 迁移前的格式：reply 是模型文本，thought/tool 自寻址。
    const legacy = [
      {
        id: "l1",
        seq: 1,
        from: "user",
        to: "group",
        kind: "message",
        body: "开始扫描",
        refs: [],
        createdAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "l2",
        seq: 2,
        from: "composer",
        to: "composer",
        kind: "thought",
        body: "先看端口",
        refs: [],
        turnId: "t1",
        createdAt: "2026-12-01T00:00:01.000Z",
      },
      {
        id: "l3",
        seq: 3,
        from: "composer",
        to: "user",
        kind: "output",
        body: "扫描完成",
        refs: [],
        turnId: "t1",
        createdAt: "2026-12-01T00:00:02.000Z",
      },
    ];
    await writeFile(
      join(dir, "mailbox.jsonl"),
      `${legacy.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf8",
    );

    const stream = await conversation.stream();

    expect(stream.map((entry) => entry.kind)).toEqual(["message", "thought", "output"]);
    expect(stream[1]?.body).toBe("先看端口");
    // 过程记录改为面向操作者，但仍与回复共享 turnId 以便折叠。
    expect(stream[1]?.to).toBe("user");
    expect(stream[2]?.body).toBe("扫描完成");
    expect(stream[2]?.turnId).toBe("t1");
  });

  it("leaves the legacy file in place after importing", async () => {
    await writeFile(
      join(dir, "mailbox.jsonl"),
      `${JSON.stringify({
        id: "l1",
        seq: 1,
        from: "user",
        to: "group",
        kind: "message",
        body: "开始",
        refs: [],
        createdAt: "2026-12-01T00:00:00.000Z",
      })}\n`,
      "utf8",
    );

    await conversation.stream();

    const legacyText = await readFile(join(dir, "mailbox.jsonl"), "utf8");
    expect(legacyText).toContain("开始");
  });

  it("is idempotent: a second read does not duplicate records", async () => {
    await writeFile(
      join(dir, "mailbox.jsonl"),
      `${JSON.stringify({
        id: "l1",
        seq: 1,
        from: "user",
        to: "group",
        kind: "message",
        body: "开始",
        refs: [],
        createdAt: "2026-12-01T00:00:00.000Z",
      })}\n`,
      "utf8",
    );

    await conversation.stream();
    await conversation.stream();
    // 新实例模拟进程重启：不能重复导入。
    const reopened = new Conversation({ dir });
    const entries = await reopened.stream();

    expect(entries).toHaveLength(1);
  });
});
