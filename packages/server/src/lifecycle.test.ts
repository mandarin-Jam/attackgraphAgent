import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskSpec } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EventSink } from "./event-hub.js";
import type { TaskEvent } from "./task-service.js";
import { TaskService } from "./task-service.js";

let root: string;
let id: number;

function config(): TaskSpec {
  return {
    name: "example.com",
    targets: ["https://example.com"],
    model: "provider/model",
  };
}

function service(): TaskService {
  id = 0;
  return new TaskService({
    runsRoot: root,
    now: () => new Date("2026-11-14T00:00:00.000Z"),
    idFactory: () => `task-${++id}`,
  });
}

beforeEach(() => {
  root = join(tmpdir(), `attackgraph-svc4-${process.pid}-${Math.random().toString(16).slice(2)}`);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("service startup recovery", () => {
  it("marks running tasks paused with the restart reason", async () => {
    const first = service();
    await first.createTask(config());
    await first.createTask(config());
    await first.createTask(config());
    await first.resumeTask("task-1");
    await first.resumeTask("task-2");
    await first.cancelTask("task-2");

    const second = service();
    const records = await second.init();

    expect(records.find((record) => record.id === "task-1")).toMatchObject({
      status: "paused",
      pauseReason: "restart",
    });
    // Cancel deletes the task; it must not reappear after a restart scan.
    expect(records.find((record) => record.id === "task-2")).toBeUndefined();
    expect(records.find((record) => record.id === "task-3")?.status).toBe("pending");
  });

  it("persists recovery to run.json", async () => {
    const first = service();
    await first.createTask(config());
    await first.resumeTask("task-1");

    await service().init();

    const third = service();
    await third.init();
    expect(third.getTask("task-1")).toMatchObject({
      status: "paused",
      pauseReason: "restart",
    });
  });

  it("is idempotent", async () => {
    const first = service();
    await first.createTask(config());
    await first.resumeTask("task-1");

    const second = service();
    const records = await second.init();
    const again = await second.init();

    expect(again).toEqual(records);
    expect(second.getTask("task-1").status).toBe("paused");
  });

  it("releases suspended nodes left behind by the interrupted run", async () => {
    const first = service();
    await first.createTask(config());
    const events = await first.eventStore("task-1");
    await events.append("composer", [
      {
        op: "node.add",
        data: { id: "N1", type: "fact", status: "suspended", title: "等待操作者" },
      },
      { op: "node.add", data: { id: "N2", type: "action", status: "running", title: "执行中" } },
    ]);

    const second = service();
    await second.init();

    const graph = await second.graph("task-1", "composer");
    expect(graph.nodes.find((node) => node.id === "N1")?.status).toBe("partial");
    expect(graph.nodes.find((node) => node.id === "N2")?.status).toBe("running");
  });

  it("rehydrates event stores during init", async () => {
    const first = service();
    await first.createTask(config());
    const events = await first.eventStore("task-1");
    await events.append("composer", [
      { op: "node.add", data: { id: "N1", type: "fact", status: "success", title: "one" } },
    ]);

    const second = service();
    await second.init();
    expect(await second.graph("task-1", "composer")).toMatchObject({ revision: 1 });
  });
});

describe("service stop", () => {
  it("pauses running tasks and closes event subscribers", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    await tasks.resumeTask("task-2");
    await tasks.cancelTask("task-2");

    let closed = false;
    const sink: EventSink<TaskEvent> = {
      write: () => true,
      close: () => {
        closed = true;
      },
    };
    tasks.hub.subscribe("task-1", sink);

    await tasks.stop();

    expect((await service().init()).find((record) => record.id === "task-1")).toMatchObject({
      status: "paused",
      pauseReason: "restart",
    });
    expect(() => tasks.getTask("task-2")).toThrow(/task not found/);
    expect(closed).toBe(true);
    expect(tasks.hub.subscriberCount()).toBe(0);
  });

  it("is safe on an empty service", async () => {
    await expect(service().stop()).resolves.toBeUndefined();
  });
});
