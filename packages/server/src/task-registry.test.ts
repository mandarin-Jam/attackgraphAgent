import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttackgraphError } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUN_DIRS, RUN_FILES } from "./run-dir.js";
import { TaskRegistry } from "./task-registry.js";

let root: string;
let idCounter: number;

function registry(options: { now?: string } = {}): TaskRegistry {
  idCounter = 0;
  return new TaskRegistry({
    runsRoot: root,
    now: () => new Date(options.now ?? "2026-11-14T00:00:00.000Z"),
    idFactory: () => `task-${++idCounter}`,
  });
}

async function create(instance: TaskRegistry, name = "example.com") {
  return instance.create({
    name,
    targets: ["https://example.com"],
    mode: "single",
    model: "provider/model",
  });
}

beforeEach(async () => {
  root = join(tmpdir(), `attackgraph-svc1-${process.pid}-${Math.random().toString(16).slice(2)}`);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("TaskRegistry.create", () => {
  it("creates a pending run record and directory skeleton", async () => {
    const tasks = registry();
    const record = await create(tasks);

    expect(record).toMatchObject({
      id: "task-1",
      status: "pending",
      chains: ["root"],
      createdAt: "2026-11-14T00:00:00.000Z",
      runDir: join(root, "task-1"),
    });

    const runJson = JSON.parse(await readFile(join(root, "task-1", RUN_FILES.run), "utf8"));
    expect(runJson).toEqual(record);
    expect(await readFile(join(root, "task-1", RUN_FILES.events), "utf8")).toBe("");

    for (const child of Object.values(RUN_DIRS)) {
      expect((await stat(join(root, "task-1", child))).isDirectory()).toBe(true);
    }
  });

  it("honours explicit ids and chain names", async () => {
    const tasks = registry();
    const record = await tasks.create({
      id: "custom",
      chain: "web",
      name: "custom",
      targets: ["https://example.com"],
      mode: "multi",
      model: "provider/model",
    });

    expect(record.id).toBe("custom");
    expect(record.chains).toEqual(["web"]);
  });

  it("rejects duplicate ids, including ids already on disk", async () => {
    const first = registry();
    await create(first);

    const duplicate = {
      id: "task-1",
      name: "duplicate",
      targets: ["https://example.com"],
      mode: "single" as const,
      model: "provider/model",
    };

    await expect(first.create(duplicate)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(registry().create(duplicate)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("rejects path traversal in task ids", async () => {
    const tasks = registry();
    await expect(
      tasks.create({
        id: "../escape",
        name: "bad",
        targets: ["https://example.com"],
        mode: "single",
        model: "provider/model",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("rejects invalid task input", async () => {
    const tasks = registry();
    await expect(
      tasks.create({ name: "", targets: [], mode: "single", model: "m" }),
    ).rejects.toBeInstanceOf(Error);
  });
});

describe("TaskRegistry persistence", () => {
  it("lists tasks deterministically", async () => {
    const tasks = registry();
    await create(tasks, "b");
    await create(tasks, "a");

    expect(tasks.list().map((record) => record.id)).toEqual(["task-1", "task-2"]);
  });

  it("reloads tasks from run directories", async () => {
    const first = registry();
    await create(first);

    const second = registry();
    expect(await second.loadAll()).toHaveLength(1);
    expect(second.get("task-1")?.name).toBe("example.com");
  });

  it("skips directories without run.json", async () => {
    await mkdir(join(root, "empty"), { recursive: true });
    expect(await registry().loadAll()).toEqual([]);
  });

  it("reports corrupt run.json as an internal error", async () => {
    await mkdir(join(root, "task-1"), { recursive: true });
    await writeFile(join(root, "task-1", RUN_FILES.run), "{not json", "utf8");

    const error = await registry()
      .load("task-1")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AttackgraphError);
    expect((error as AttackgraphError).code).toBe("INTERNAL_ERROR");
  });

  it("persists lifecycle transitions", async () => {
    const tasks = registry();
    await create(tasks);
    await tasks.transition("task-1", "running");
    const completed = await tasks.transition("task-1", "completed", {
      outcome: "partial",
      now: "2026-11-14T02:00:00.000Z",
    });

    expect(completed).toMatchObject({ status: "completed", outcome: "partial" });
    expect((await registry().load("task-1")).status).toBe("completed");
  });

  it("rejects invalid transitions without writing", async () => {
    const tasks = registry();
    await create(tasks);
    await expect(tasks.transition("task-1", "completed")).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    expect((await registry().load("task-1")).status).toBe("pending");
  });

  it("recovers only running tasks after a restart", async () => {
    const tasks = registry();
    await create(tasks);
    await create(tasks);
    await create(tasks);
    await tasks.transition("task-1", "running");
    await tasks.transition("task-2", "running");
    await tasks.transition("task-2", "completed");

    const recovered = await registry().recoverAfterRestart({ now: "2026-11-14T03:00:00.000Z" });

    expect(recovered.map((record) => record.id)).toEqual(["task-1"]);
    expect(recovered[0]).toMatchObject({ status: "paused", pauseReason: "restart" });
    expect((await registry().load("task-2")).status).toBe("completed");
    expect((await registry().load("task-3")).status).toBe("pending");
  });
});
