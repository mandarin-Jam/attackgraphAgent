import { rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NoteDiscussant, NoteDiscussantRequest } from "@attackgraph/agent";
import type { TaskConfigFile, TaskRecord } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type StartedHttpServer, startHttpServer } from "./http.js";
import { TaskService } from "./task-service.js";

const config: TaskConfigFile = {
  version: 1,
  task: {
    name: "note-discussion.example",
    targets: ["https://note-discussion.example"],
    mode: "single",
    model: "fake-model",
  },
};

let root: string;
let service: TaskService;
let started: StartedHttpServer;
let task: TaskRecord;
let requests: NoteDiscussantRequest[];

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${started.url}${path}`, init);
}

async function post(path: string, body: unknown): Promise<Response> {
  return call(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  root = join(tmpdir(), `attackgraph-discussion-${process.pid}-${Math.random().toString(16)}`);
  requests = [];
  const discussant: NoteDiscussant = {
    async discuss(request) {
      requests.push(request);
      return `讨论回答 ${requests.length}`;
    },
  };
  service = new TaskService({
    runsRoot: root,
    now: () => new Date("2026-11-15T00:00:00.000Z"),
    noteDiscussantFactory: () => discussant,
  });
  await service.init();
  task = await service.createTask(config);
  const events = await service.eventStore(task.id);
  await events.append("root", [
    {
      op: "node.add",
      data: {
        id: "N1",
        type: "action",
        status: "success",
        title: "登录接口",
        lines: ["POST /login"],
        refs: [],
      },
    },
  ]);
  await service.createUserNode(task.id, "root", {
    anchor: "N1",
    lines: ["关注 JWT 处理方式"],
  });
  started = await startHttpServer(service, { port: 0 });
});

afterEach(async () => {
  await started.close();
  await service.stop();
  await rm(root, { recursive: true, force: true });
});

describe("note discussion HTTP contract", () => {
  it("answers and continues a conversation without touching the event log or revision", async () => {
    const eventsPath = join(task.runDir, "events.jsonl");
    const before = await stat(eventsPath);
    const beforeRevision = (await service.graph(task.id, "root")).revision;

    const startResponse = await post(`/api/tasks/${task.id}/chains/root/note-discussions`, {
      noteId: "U1",
    });
    expect(startResponse.status).toBe(201);
    const startedBody = (await startResponse.json()) as {
      sessionId: string;
      message: string;
    };
    expect(startedBody.message).toBe("讨论回答 1");
    expect(startedBody.sessionId.length).toBeGreaterThan(0);
    expect(requests[0]?.instructions).toContain("关注 JWT 处理方式");

    const replyResponse = await post(
      `/api/tasks/${task.id}/chains/root/note-discussions/${startedBody.sessionId}/messages`,
      { content: "这个方向优先级如何？" },
    );
    expect(replyResponse.status).toBe(200);
    expect(await replyResponse.json()).toMatchObject({ message: "讨论回答 2" });
    expect(requests[1]?.messages.at(-1)).toMatchObject({
      role: "user",
      content: "这个方向优先级如何？",
    });
    // Frozen context: same instructions, same revision text.
    expect(requests[1]?.instructions).toBe(requests[0]?.instructions);

    const after = await stat(eventsPath);
    expect(after.size).toBe(before.size);
    expect((await service.graph(task.id, "root")).revision).toBe(beforeRevision);

    const closeResponse = await call(
      `/api/tasks/${task.id}/chains/root/note-discussions/${startedBody.sessionId}`,
      { method: "DELETE" },
    );
    expect(closeResponse.status).toBe(204);

    const lateReply = await post(
      `/api/tasks/${task.id}/chains/root/note-discussions/${startedBody.sessionId}/messages`,
      { content: "关闭后还能继续吗？" },
    );
    expect(lateReply.status).toBe(404);
  });

  it("rejects invalid notes, payloads, and foreign sessions", async () => {
    const missing = await post(`/api/tasks/${task.id}/chains/root/note-discussions`, {
      noteId: "U9",
    });
    expect(missing.status).toBe(400);

    const notNote = await post(`/api/tasks/${task.id}/chains/root/note-discussions`, {
      noteId: "N1",
    });
    expect(notNote.status).toBe(400);

    const unknownChain = await post(`/api/tasks/${task.id}/chains/nope/note-discussions`, {
      noteId: "U1",
    });
    expect(unknownChain.status).toBe(404);

    const emptyMessage = await post(
      `/api/tasks/${task.id}/chains/root/note-discussions/ghost/messages`,
      { content: "   " },
    );
    expect(emptyMessage.status).toBe(400);

    const noSession = await post(
      `/api/tasks/${task.id}/chains/root/note-discussions/ghost/messages`,
      { content: "你好" },
    );
    expect(noSession.status).toBe(404);
  });

  it("reports a clear error when no discussant is configured", async () => {
    const unconfigured = new TaskService({ runsRoot: join(root, "other") });
    await unconfigured.init();
    const other = await unconfigured.createTask(config);
    const events = await unconfigured.eventStore(other.id);
    await events.append("root", [
      {
        op: "node.add",
        data: { id: "N1", type: "action", status: "success", title: "锚点", lines: [], refs: [] },
      },
    ]);
    await unconfigured.createUserNode(other.id, "root", { anchor: "N1", lines: ["注释"] });

    await expect(
      unconfigured.startNoteDiscussion(
        other.id,
        "root",
        { noteId: "U1" },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "AGENT_ERROR" });
    await unconfigured.stop();
  });
});
