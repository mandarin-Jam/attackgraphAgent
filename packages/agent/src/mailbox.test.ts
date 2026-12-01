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
  it("assigns monotonic seq numbers", async () => {
    const first = await mailbox.append({ from: "sub-1", to: "root", kind: "result", body: "完成" });
    const second = await mailbox.append({
      from: "sub-2",
      to: "root",
      kind: "result",
      body: "完成",
    });
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
  });

  it("returns only unread messages addressed to the agent", async () => {
    await mailbox.append({ from: "sub-1", to: "root", kind: "result", body: "A 完成" });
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
      kind: "result",
      body: "完成",
    });
    const before = await mailbox.pendingFor("root");
    expect(before.messages).toHaveLength(1);

    await mailbox.acknowledge("root", first.seq);
    const after = await mailbox.pendingFor("root");
    expect(after.messages).toEqual([]);
  });

  it("never moves a cursor backwards", async () => {
    await mailbox.append({ from: "sub-1", to: "root", kind: "result", body: "一" });
    const second = await mailbox.append({
      from: "sub-2",
      to: "root",
      kind: "result",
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
          kind: "result",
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
          kind: "result",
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
    await mailbox.append({ from: "sub-1", to: "root", kind: "result", body: "无越权" });

    const history = await mailbox.history("user");
    expect(history).toHaveLength(2);
  });

  it("acknowledgeAll marks everything read", async () => {
    await mailbox.append({ from: "sub-1", to: "root", kind: "result", body: "一" });
    await mailbox.append({ from: "sub-2", to: "root", kind: "result", body: "二" });
    const seq = await mailbox.acknowledgeAll("root");
    expect(seq).toBe(2);
    expect((await mailbox.pendingFor("root")).messages).toEqual([]);
  });
});
