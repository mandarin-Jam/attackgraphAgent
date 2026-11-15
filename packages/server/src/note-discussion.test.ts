import type { NoteDiscussant, NoteDiscussantRequest, UserProxyWiring } from "@attackgraph/agent";
import type { GraphNode, GraphProjection, TaskRecord } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { NoteDiscussionService } from "./note-discussion.js";

const task: TaskRecord = {
  id: "task-1",
  name: "discussion.example",
  targets: ["https://discussion.example"],
  mode: "single",
  model: "fake-model",
  status: "running",
  createdAt: "2026-11-15T00:00:00.000Z",
  runDir: "/tmp/discussion.example",
  chains: ["root"],
};

function node(overrides: Partial<GraphNode> & Pick<GraphNode, "id">): GraphNode {
  return {
    type: "action",
    status: "success",
    title: overrides.id,
    lines: [],
    refs: [],
    significance: null,
    archived: false,
    ...overrides,
  };
}

function projection(revision = 3): GraphProjection {
  return {
    chain: "root",
    title: "讨论画布",
    agent: "tester",
    nodes: [
      node({ id: "N1", title: "登录接口", lines: ["POST /login"] }),
      node({
        id: "U1",
        type: "note",
        status: "ready",
        title: "操作者注释",
        lines: ["关注 JWT 处理"],
        anchor: "N1",
      }),
    ],
    edges: [],
    revision,
  };
}

class FakeDiscussant implements NoteDiscussant {
  readonly requests: NoteDiscussantRequest[] = [];
  private counter = 0;

  async discuss(request: NoteDiscussantRequest): Promise<string> {
    this.requests.push(request);
    this.counter += 1;
    return `回答 ${this.counter}`;
  }
}

class BlockingDiscussant implements NoteDiscussant {
  private release: (() => void) | undefined;
  private calls = 0;

  discuss(request: NoteDiscussantRequest): Promise<string> {
    this.calls += 1;
    if (this.calls === 1) return Promise.resolve("首次回答");
    return new Promise((resolve, reject) => {
      request.signal.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
      this.release = () => resolve("阻塞后回答");
    });
  }

  unblock(): void {
    this.release?.();
  }
}

function serviceWith(
  discussant: NoteDiscussant,
  overrides: Partial<ConstructorParameters<typeof NoteDiscussionService>[0]> = {},
) {
  return new NoteDiscussionService({
    discussantFactory: () => discussant,
    taskFor: () => task,
    projectionFor: async () => projection(),
    ...overrides,
  });
}

const signal = new AbortController().signal;

describe("NoteDiscussionService", () => {
  it("answers the opening turn and reuses frozen context for follow-ups", async () => {
    const discussant = new FakeDiscussant();
    let current = projection(3);
    const service = serviceWith(discussant, {
      projectionFor: async () => current,
    });

    const started = await service.start("task-1", "root", { noteId: "U1" }, signal);
    expect(started.sessionId).not.toBe("");
    expect(started.message).toBe("回答 1");
    expect(discussant.requests[0]?.instructions).toContain("关注 JWT 处理");
    expect(discussant.requests[0]?.messages).toEqual([
      {
        role: "user",
        content: "请基于这条注释和冻结的图上下文，说明这条注释带来的新推理方向。",
      },
    ]);

    // The canvas moves on, but the session keeps its original context.
    current = projection(9);
    const replied = await service.reply(
      "task-1",
      "root",
      started.sessionId,
      { content: "那下一步呢？" },
      signal,
    );

    expect(replied.message).toBe("回答 2");
    expect(discussant.requests[1]?.instructions).toBe(discussant.requests[0]?.instructions);
    expect(discussant.requests[1]?.instructions).toContain("revision: 3");
    expect(discussant.requests[1]?.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    expect(discussant.requests[1]?.messages.at(-1)?.content).toBe("那下一步呢？");
    service.close();
  });

  it("rejects concurrent turns and closes sessions idempotently", async () => {
    const blocking = new BlockingDiscussant();
    const service = serviceWith(blocking);
    const started = await service.start("task-1", "root", { noteId: "U1" }, signal);

    const pending = service.reply(
      "task-1",
      "root",
      started.sessionId,
      { content: "慢问题" },
      signal,
    );
    await Promise.resolve();
    await expect(
      service.reply("task-1", "root", started.sessionId, { content: "并发问题" }, signal),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    blocking.unblock();
    await expect(pending).resolves.toMatchObject({ message: "阻塞后回答" });

    service.delete("task-1", "root", started.sessionId);
    service.delete("task-1", "root", started.sessionId);
    expect(service.size).toBe(0);
    await expect(
      service.reply("task-1", "root", started.sessionId, { content: "还在吗" }, signal),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    service.close();
  });

  it("does not abort the request signal when a reply completes", async () => {
    const controller = new AbortController();
    const service = serviceWith(new FakeDiscussant());
    const started = await service.start("task-1", "root", { noteId: "U1" }, controller.signal);
    await service.reply(
      "task-1",
      "root",
      started.sessionId,
      { content: "继续" },
      controller.signal,
    );
    expect(controller.signal.aborted).toBe(false);
    service.close();
  });

  it("expires idle sessions and clears task sessions", async () => {
    let now = 1_000;
    const service = serviceWith(new FakeDiscussant(), {
      now: () => now,
      ttlMs: 100,
    });

    const first = await service.start("task-1", "root", { noteId: "U1" }, signal);
    expect(service.size).toBe(1);

    now += 101;
    service.sweepExpired();
    expect(service.size).toBe(0);
    await expect(
      service.reply("task-1", "root", first.sessionId, { content: "过期了" }, signal),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await service.start("task-1", "root", { noteId: "U1" }, signal);
    service.clearTask("task-1");
    expect(service.size).toBe(0);
    service.close();
  });

  it("enforces session ownership and per-task session limits", async () => {
    const service = serviceWith(new FakeDiscussant(), { maxSessionsPerTask: 2 });
    const first = await service.start("task-1", "root", { noteId: "U1" }, signal);
    await service.start("task-1", "root", { noteId: "U1" }, signal);
    expect(service.countForTask("task-1")).toBe(2);

    // A third session evicts the oldest one.
    await service.start("task-1", "root", { noteId: "U1" }, signal);
    expect(service.countForTask("task-1")).toBe(2);
    await expect(
      service.reply("task-1", "root", first.sessionId, { content: "被淘汰" }, signal),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const owned = await service.start("task-1", "root", { noteId: "U1" }, signal);
    expect(() => service.delete("other-task", "root", owned.sessionId)).toThrow(/不属于该画布/);
    service.close();
  });

  it("wires the proxy to the root chain and surfaces forwarding", async () => {
    let wiring: UserProxyWiring | undefined;
    const discussant: NoteDiscussant = {
      async discuss(request: NoteDiscussantRequest) {
        expect(request.instructions).toContain("关注 JWT 处理");
        return { message: "已转交给 root。", forwarded: true, targets: ["root"] };
      },
    };
    const service = new NoteDiscussionService({
      discussantFactory: (_task, value) => {
        wiring = value;
        return discussant;
      },
      taskFor: () => task,
      projectionFor: async () => projection(),
    });

    const started = await service.start("task-1", "root", { noteId: "U1" }, signal);
    expect(started.forwarded).toBe(true);
    expect(wiring).toMatchObject({
      target: { id: "root", chain: "root" },
      noteRef: "root/U1",
    });
    expect(wiring?.messageBusPath.endsWith("agent-messages.jsonl")).toBe(true);
    expect(wiring?.messageBusPath.startsWith(task.runDir)).toBe(true);

    const replied = await service.reply(
      "task-1",
      "root",
      started.sessionId,
      { content: "继续" },
      signal,
    );
    expect(replied.forwarded).toBe(true);
    service.close();
  });

  it("records model errors without leaving a failed user turn behind", async () => {
    let calls = 0;
    const discussant: NoteDiscussant = {
      async discuss() {
        calls += 1;
        if (calls === 2) throw new Error("model down");
        return `回答 ${calls}`;
      },
    };
    const service = serviceWith(discussant);
    const started = await service.start("task-1", "root", { noteId: "U1" }, signal);

    await expect(
      service.reply("task-1", "root", started.sessionId, { content: "会失败" }, signal),
    ).rejects.toThrow("model down");
    const retry = await service.reply(
      "task-1",
      "root",
      started.sessionId,
      { content: "重试成功" },
      signal,
    );
    expect(retry.message).toBe("回答 3");
    service.close();
  });
});
