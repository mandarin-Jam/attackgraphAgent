import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskSpec } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskExecutor } from "./task-executor.js";
import { type TaskEvent, TaskService } from "./task-service.js";
import { VulnIndex } from "./vuln-index.js";

let root: string;
let id: number;

function service(): TaskService {
  id = 0;
  return new TaskService({
    runsRoot: root,
    now: () => new Date("2026-11-14T00:00:00.000Z"),
    idFactory: () => `task-${++id}`,
  });
}

function config(overrides: Partial<TaskSpec> = {}): TaskSpec {
  return {
    name: "example.com",
    targets: ["https://example.com"],
    model: "provider/model",
    ...overrides,
  };
}

beforeEach(() => {
  root = join(tmpdir(), `attackgraph-svc3-${process.pid}-${Math.random().toString(16).slice(2)}`);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("TaskService tasks", () => {
  it("creates, lists, and fetches tasks", async () => {
    const tasks = service();
    const record = await tasks.createTask(config());

    expect(record).toMatchObject({ id: "task-1", status: "pending", chains: ["composer"] });
    expect(tasks.listTasks()).toEqual([record]);
    expect(tasks.getTask("task-1")).toEqual(record);
    expect(tasks.stateOf("task-1")).toBe("pending");
  });

  it("mirrors task creation and deletion into the vulnerability index", async () => {
    id = 0;
    const index = new VulnIndex({ dbPath: join(root, "index.db") });
    try {
      const tasks = new TaskService({
        runsRoot: root,
        now: () => new Date("2026-11-14T00:00:00.000Z"),
        idFactory: () => `task-${++id}`,
        vulnIndex: index,
      });
      const first = await tasks.createTask(config());
      const second = await tasks.createTask(config({ name: "second.example" }));

      expect(index.stats().tasks.map((task) => task.taskId)).toEqual([first.id, second.id]);

      await tasks.deleteTask(first.id);
      expect(index.stats().tasks.map((task) => task.taskId)).toEqual([second.id]);
    } finally {
      index.close();
    }
  });

  it("moves through pause, resume, and cancel", async () => {
    const tasks = service();
    await tasks.createTask(config());

    expect((await tasks.resumeTask("task-1")).status).toBe("running");
    expect((await tasks.pauseTask("task-1")).status).toBe("paused");
    expect(await tasks.pauseTask("task-1").catch((error) => error)).toMatchObject({
      code: "INVALID_STATE",
    });
    expect((await tasks.resumeTask("task-1")).status).toBe("running");
    // Cancel is terminal and deletes the task outright.
    await tasks.cancelTask("task-1");
    expect(() => tasks.getTask("task-1")).toThrow(/task not found/);
    expect(tasks.listTasks()).toEqual([]);
  });

  it("rejects unknown tasks and invalid specs", async () => {
    const tasks = service();
    expect(() => tasks.getTask("missing")).toThrow(/task not found/);
    await expect(tasks.createTask({ name: "", targets: [], model: "m" })).rejects.toBeDefined();
  });

  it("stages attachment contents into workspace/attachments", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");

    const staged = await tasks.attachFiles({
      taskId: "task-1",
      files: [
        { name: "note.txt", content: "hello", encoding: "utf8" },
        {
          name: "blob.bin",
          content: Buffer.from([0x00, 0xff, 0x10]).toString("base64"),
          encoding: "base64",
        },
      ],
    });

    expect(staged).toEqual([
      { name: "blob.bin", bytes: 3, containerPath: "/workspace/attachments/blob.bin" },
      { name: "note.txt", bytes: 5, containerPath: "/workspace/attachments/note.txt" },
    ]);
    expect(await tasks.listAttachments("task-1")).toEqual(staged);
    expect(
      await readFile(join(root, "task-1", "workspace", "attachments", "note.txt"), "utf8"),
    ).toBe("hello");
  });

  it("de-duplicates attachment names and rejects empty files", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");

    const staged = await tasks.attachFiles({
      taskId: "task-1",
      files: [
        { name: "a.txt", content: "one", encoding: "utf8" },
        { name: "a.txt", content: "two", encoding: "utf8" },
      ],
    });
    expect(staged.map((file) => file.name)).toEqual(["a (1).txt", "a.txt"]);

    await expect(
      tasks.attachFiles({
        taskId: "task-1",
        files: [{ name: "e", content: "", encoding: "utf8" }],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("refuses attachments once the task is archived", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    await tasks.archiveTask("task-1");
    await expect(
      tasks.attachFiles({
        taskId: "task-1",
        files: [{ name: "x", content: "y", encoding: "utf8" }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("archives a task from any state and refuses to resume it", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    const archived = await tasks.archiveTask("task-1");
    expect(archived.status).toBe("archived");
    await expect(tasks.resumeTask("task-1")).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("resumes a completed task with new instructions", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    // Simulate the loop finishing with a summary (no executor in this test).
    await tasks.markComplete("task-1");
    expect(tasks.getTask("task-1").status).toBe("completed");
    // `completed` is resumable: it summarized and awaits a follow-up.
    await expect(tasks.resumeTask("task-1")).resolves.toMatchObject({ status: "running" });
  });

  it("deletes tasks and their run directories", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    await tasks.createTask(config());

    await tasks.deleteTask("task-1");
    expect(tasks.listTasks().map((record) => record.id)).toEqual(["task-2"]);
    await expect(readdir(join(root, "task-1"))).rejects.toMatchObject({ code: "ENOENT" });

    await tasks.deleteTask("task-2");
    await expect(readdir(join(root, "task-2"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("releases retained sandboxes before deleting run directories", async () => {
    const disposed: string[] = [];
    const dirPresent: boolean[] = [];
    const executor: TaskExecutor = {
      start: () => {
        throw new Error("tasks are not started in this test");
      },
      dispose: async (taskId) => {
        disposed.push(taskId);
        dirPresent.push(existsSync(join(root, taskId)));
      },
    };
    id = 0;
    const tasks = new TaskService({
      runsRoot: root,
      idFactory: () => `task-${++id}`,
      executor,
    });
    await tasks.createTask(config());
    await tasks.createTask(config());

    await tasks.cancelTask("task-1");
    await tasks.deleteTask("task-2");

    // Sandbox teardown must run while the directory still exists: a live
    // container bind-mounts `workspace/`, and Windows then refuses to rmdir.
    expect(disposed).toEqual(["task-1", "task-2"]);
    expect(dirPresent).toEqual([true, true]);
    await expect(readdir(join(root, "task-1"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readdir(join(root, "task-2"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("coalesces concurrent cancel calls into a single teardown", async () => {
    let disposeCount = 0;
    const executor: TaskExecutor = {
      start: () => {
        throw new Error("tasks are not started in this test");
      },
      dispose: async () => {
        disposeCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
      },
    };
    id = 0;
    const tasks = new TaskService({
      runsRoot: root,
      idFactory: () => `task-${++id}`,
      executor,
    });
    await tasks.createTask(config());

    await Promise.all([tasks.cancelTask("task-1"), tasks.cancelTask("task-1")]);

    expect(disposeCount).toBe(1);
    expect(() => tasks.getTask("task-1")).toThrow(/task not found/);
    await expect(readdir(join(root, "task-1"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("TaskService graph, layout, and SVG", () => {
  it("exposes the current projection and chain summaries", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    const events = await tasks.eventStore("task-1");
    await events.append("composer", [
      { op: "chain.create", data: { title: "Root canvas" } },
      { op: "node.add", data: { id: "N1", type: "fact", status: "success", title: "one" } },
    ]);

    const graph = await tasks.graph("task-1", "composer");
    expect(graph.revision).toBe(2);
    expect(graph.nodes.map((node) => node.id)).toEqual(["N1"]);

    const chains = await tasks.chains("task-1");
    expect(chains).toHaveLength(1);
    expect(chains[0]).toMatchObject({ chain: "composer", title: "Root canvas", nodeCount: 1 });
  });

  it("computes and caches layout and SVG", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    const events = await tasks.eventStore("task-1");
    await events.append("composer", [
      { op: "node.add", data: { id: "N1", type: "fact", status: "success", title: "one" } },
      { op: "node.add", data: { id: "N2", type: "action", status: "running", title: "two" } },
      { op: "edge.add", data: { from: "N1", to: "N2" } },
    ]);

    const layout = await tasks.layout("task-1", "composer");
    expect(layout.nodes).toHaveLength(2);
    expect(await readdir(join(root, "task-1", "layout"))).toEqual(["composer.json"]);

    const svg = await tasks.svg("task-1", "composer");
    expect(svg).toContain('data-id="N1"');
    expect(svg).toContain('data-id="N2"');
  });

  it("updates only the layout revision for text-only changes", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    const events = await tasks.eventStore("task-1");
    await events.append("composer", [
      { op: "node.add", data: { id: "N1", type: "fact", status: "success", title: "one" } },
    ]);
    const first = await tasks.layout("task-1", "composer");

    await events.append("composer", [{ op: "node.update", data: { id: "N1", title: "renamed" } }]);
    const second = await tasks.layout("task-1", "composer");

    expect(second.revision).toBe(2);
    expect(second.nodes).toEqual(first.nodes);
    expect(second.fingerprint).toBe(first.fingerprint);
  });

  it("rejects stale revision requests and unknown chains", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    await expect(tasks.svg("task-1", "composer", 99)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(tasks.graph("task-1", "sub")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("reports empty artifacts and reports", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");

    expect(await tasks.artifacts("task-1")).toEqual({ taskId: "task-1", artifacts: [] });
    expect(await tasks.reports("task-1")).toEqual({ summary: null, vulnerabilities: [] });
  });
});

describe("TaskService operator messages", () => {
  it("routes operator messages by referenced chain and never writes a proxy role", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");

    const [message] = await tasks.postMessage("task-1", {
      from: "user",
      kind: "request",
      body: "先看登录接口",
      refs: ["composer/N1", "missing/N2"],
    });

    expect(message).toMatchObject({
      from: "user",
      fromName: "操作者",
      to: "composer",
      toChain: "composer",
      kind: "request",
      refs: ["composer/N1", "missing/N2"],
    });
    expect(message?.fromRole).toBeUndefined();
    expect(message?.groupId).toBeUndefined();
    expect((await tasks.messages("task-1", "composer")).map((item) => item.id)).toContain(
      message?.id,
    );
  });

  it("sends to an explicit @agent target and announces to everyone otherwise", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");

    const single = await tasks.postMessage("task-1", {
      from: "user",
      kind: "inform",
      body: "@composer 先做侦察",
      to: "composer",
    });
    expect(single.map((message) => message.toChain)).toEqual(["composer"]);
    expect(single[0]?.broadcast).toBeUndefined();

    const announced = await tasks.postMessage("task-1", {
      from: "user",
      kind: "inform",
      body: "全体注意：目标是内网",
      broadcast: true,
    });
    expect(announced).toHaveLength(1);
    expect(announced[0]?.toChain).toBe("composer");
    expect(announced[0]?.body).toBe("全体注意：目标是内网");
  });

  it("wakes a completed task when the operator posts a message", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    await tasks.markComplete("task-1");
    expect(tasks.getTask("task-1").status).toBe("completed");

    await tasks.postMessage("task-1", { from: "user", kind: "request", body: "继续" });
    expect(tasks.getTask("task-1").status).toBe("running");
  });

  it("answers an operator message on a paused task instead of staying silent", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    await tasks.pauseTask("task-1");

    await tasks.postMessage("task-1", { from: "user", kind: "request", body: "进展如何？" });
    expect(tasks.getTask("task-1").status).toBe("running");
  });

  it("publishes graph progress for node add/update batches", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    const runtime = await tasks.messages("task-1");
    expect(runtime).toBeDefined();

    const pushed: TaskEvent[] = [];
    tasks.hub.subscribe(
      "task-1",
      {
        write: (event) => {
          if (event.event === "graph.progress") pushed.push(event);
          return true;
        },
      },
      0,
    );

    const events = await tasks.eventStore("task-1");
    await events.append("composer", [
      {
        op: "node.add",
        data: { id: "A1", type: "action", status: "running", title: "开始扫描" },
      },
    ]);

    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.payload).toMatchObject({
      chain: "composer",
      nodeId: "A1",
      status: "running",
      title: "开始扫描",
    });
  });

  it("refuses operator messages on archived tasks", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    await tasks.archiveTask("task-1");

    await expect(
      tasks.postMessage("task-1", { from: "user", kind: "request", body: "继续" }),
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("rejects operator messages no run would ever answer", async () => {
    const tasks = service();
    await tasks.createTask(config());

    // `pending` never runs until started; accepting the message would leave the
    // operator waiting forever.
    await expect(
      tasks.postMessage("task-1", { from: "user", kind: "request", body: "开始吗" }),
    ).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: expect.stringContaining("尚未启动"),
    });

    // An execution that fails ends as `completed` with `outcome: "error"`, which
    // cannot be revived by a message.
    const failing: TaskExecutor = {
      start: () => ({
        result: Promise.resolve({ status: "error", error: { code: "AGENT_ERROR", message: "x" } }),
        pause: () => undefined,
        cancel: () => undefined,
      }),
    };
    id = 0;
    const broken = new TaskService({
      runsRoot: join(root, "failing"),
      idFactory: () => `task-${++id}`,
      executor: failing,
    });
    const failingTask = await broken.createTask(config());
    await broken.startTask(failingTask.id);
    await vi.waitFor(() => {
      const record = broken.listTasks().find((entry) => entry.id === failingTask.id);
      expect(record?.outcome).toBe("error");
    });

    // A failed run must not swallow operator messages silently.
    await expect(
      broken.postMessage(failingTask.id, { from: "user", kind: "request", body: "还在吗" }),
    ).rejects.toMatchObject({
      code: "INVALID_STATE",
      message: expect.stringContaining("错误结束"),
    });
  });

  it("pushes message.posted so the chat panel can stream instead of polling", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    // 先建立 runtime，事件才有地方发布。
    await tasks.messages("task-1");

    const pushed: TaskEvent[] = [];
    // 与真实主进程一致：订阅时先带初始序号，避免首条事件被当作过期丢弃。
    tasks.hub.subscribe(
      "task-1",
      {
        write: (event) => {
          if (event.event === "message.posted") pushed.push(event);
          return true;
        },
      },
      0,
    );

    await tasks.postMessage("task-1", { from: "user", kind: "inform", body: "@composer 先侦察" });

    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.payload).toMatchObject({
      from: "user",
      to: "composer",
      body: "@composer 先侦察",
      kind: "inform",
    });
  });
});

describe("TaskService sandbox terminal", () => {
  function executor(): TaskExecutor {
    return {
      start: () => ({
        result: Promise.resolve({ status: "completed" }),
        pause: () => undefined,
        cancel: () => undefined,
      }),
      shellTarget: async (taskId) => ({ containerId: `container-${taskId}` }),
    };
  }

  it("exposes the container id for the host-side ttyd bridge", async () => {
    id = 0;
    const tasks = new TaskService({
      runsRoot: root,
      now: () => new Date("2026-11-14T00:00:00.000Z"),
      idFactory: () => `task-${++id}`,
      executor: executor(),
    });
    await tasks.createTask(config());

    expect(await tasks.sandboxShellTarget("task-1")).toEqual({
      containerId: "container-task-1",
    });
  });

  it("rejects terminal access when the executor has no sandbox support", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");

    await expect(tasks.sandboxShellTarget("task-1")).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
  });
});
