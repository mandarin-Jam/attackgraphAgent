import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GlobalLimits, TaskConfigFile } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskService } from "./task-service.js";

let root: string;
let id: number;

function service(limits?: GlobalLimits): TaskService {
  id = 0;
  return new TaskService({
    runsRoot: root,
    now: () => new Date("2026-11-14T00:00:00.000Z"),
    idFactory: () => `task-${++id}`,
    ...(limits === undefined ? {} : { limits }),
  });
}

function config(overrides: Partial<TaskConfigFile["task"]> = {}): TaskConfigFile {
  return {
    version: 1,
    task: {
      name: "example.com",
      targets: ["https://example.com"],
      mode: "single",
      model: "provider/model",
      ...overrides,
    },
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

    expect(record).toMatchObject({ id: "task-1", status: "pending", chains: ["root"] });
    expect(tasks.listTasks()).toEqual([record]);
    expect(tasks.getTask("task-1")).toEqual(record);
    expect(tasks.stateOf("task-1")).toBe("pending");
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
    expect((await tasks.cancelTask("task-1")).status).toBe("cancelled");
  });

  it("rejects unknown tasks and invalid configs", async () => {
    const tasks = service();
    expect(() => tasks.getTask("missing")).toThrow(/task not found/);
    await expect(
      tasks.createTask({ version: 1, task: { name: "", targets: [], mode: "single", model: "m" } }),
    ).rejects.toBeDefined();
  });

  it("enforces max_concurrent_tasks on create, resume, and cancel release", async () => {
    const limits: GlobalLimits = {
      max_concurrent_tasks: 2,
      max_total_agents: 8,
      max_total_sandboxes: 4,
    };
    const tasks = service(limits);
    await tasks.createTask(config());
    await tasks.createTask(config());
    await tasks.resumeTask("task-1");
    await tasks.resumeTask("task-2");

    await expect(tasks.createTask(config())).rejects.toMatchObject({
      code: "CONFLICT",
      details: { limit: 2, active: 2 },
    });

    await tasks.cancelTask("task-1");
    await expect(tasks.createTask(config())).resolves.toMatchObject({ id: "task-3" });
  });

  it("re-checks capacity when resuming a persisted task", async () => {
    const permissive = service();
    await permissive.createTask(config());
    await permissive.createTask(config());
    await permissive.resumeTask("task-1");
    await permissive.resumeTask("task-2");

    const limited = service({
      max_concurrent_tasks: 1,
      max_total_agents: 8,
      max_total_sandboxes: 4,
    });
    await limited.init();
    // Startup recovery pauses both; only one may be resumed at a time.
    await expect(limited.resumeTask("task-2")).resolves.toMatchObject({ status: "running" });
    await expect(limited.resumeTask("task-1")).rejects.toMatchObject({
      code: "CONFLICT",
      details: { limit: 1, active: 1 },
    });
  });

  it("deletes tasks while keeping or removing the run directory", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await tasks.createTask(config());

    await tasks.deleteTask("task-1");
    expect(tasks.listTasks().map((record) => record.id)).toEqual(["task-2"]);
    expect(await readdir(join(root, "task-1"))).toContain("run.json");

    await tasks.deleteTask("task-2", { deleteRun: true });
    await expect(readdir(join(root, "task-2"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("TaskService graph, layout, and SVG", () => {
  it("exposes the current projection and chain summaries", async () => {
    const tasks = service();
    await tasks.createTask(config());
    const events = await tasks.eventStore("task-1");
    await events.append("root", [
      { op: "chain.create", data: { title: "Root canvas" } },
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "one" } },
    ]);

    const graph = await tasks.graph("task-1", "root");
    expect(graph.revision).toBe(2);
    expect(graph.nodes.map((node) => node.id)).toEqual(["N1"]);

    const chains = await tasks.chains("task-1");
    expect(chains).toHaveLength(1);
    expect(chains[0]).toMatchObject({ chain: "root", title: "Root canvas", nodeCount: 1 });
  });

  it("computes and caches layout and SVG", async () => {
    const tasks = service();
    await tasks.createTask(config());
    const events = await tasks.eventStore("task-1");
    await events.append("root", [
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "one" } },
      { op: "node.add", data: { id: "N2", type: "action", status: "running", title: "two" } },
      { op: "edge.add", data: { from: "N1", to: "N2" } },
    ]);

    const layout = await tasks.layout("task-1", "root");
    expect(layout.nodes).toHaveLength(2);
    expect(await readdir(join(root, "task-1", "layout"))).toEqual(["root.json"]);

    const svg = await tasks.svg("task-1", "root");
    expect(svg).toContain('data-id="N1"');
    expect(svg).toContain('data-id="N2"');
  });

  it("updates only the layout revision for text-only changes", async () => {
    const tasks = service();
    await tasks.createTask(config());
    const events = await tasks.eventStore("task-1");
    await events.append("root", [
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "one" } },
    ]);
    const first = await tasks.layout("task-1", "root");

    await events.append("root", [{ op: "node.update", data: { id: "N1", title: "renamed" } }]);
    const second = await tasks.layout("task-1", "root");

    expect(second.revision).toBe(2);
    expect(second.nodes).toEqual(first.nodes);
    expect(second.fingerprint).toBe(first.fingerprint);
  });

  it("rejects stale revision requests and unknown chains", async () => {
    const tasks = service();
    await tasks.createTask(config());
    await expect(tasks.svg("task-1", "root", 99)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(tasks.graph("task-1", "sub")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("creates and updates operator annotation nodes", async () => {
    const tasks = service();
    await tasks.createTask(config());
    const events = await tasks.eventStore("task-1");
    await events.append("root", [
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "扫描" } },
      { op: "node.add", data: { id: "N2", type: "asset", status: "success", title: "主机" } },
    ]);

    const created = await tasks.createUserNode("task-1", "root", {
      anchor: "N1",
      lines: ["检查 /admin"],
      refs: ["N2"],
    });
    expect(created.node).toMatchObject({
      id: "U1",
      type: "note",
      status: "ready",
      title: "检查 /admin",
      anchor: "N1",
      refs: ["N2"],
    });
    expect(created.revision).toBe(3);

    const updated = await tasks.updateUserNode("task-1", "root", "U1", {
      lines: ["已验证"],
      refs: ["N2"],
    });
    expect(updated).toMatchObject({
      revision: 4,
      node: { id: "U1", type: "note", title: "已验证", lines: ["已验证"], anchor: "N1" },
    });

    const second = await tasks.createUserNode("task-1", "root", {
      anchor: "N2",
      lines: ["目标"],
    });
    expect(second.node).toMatchObject({ id: "U2", title: "目标", anchor: "N2" });

    const graph = await tasks.graph("task-1", "root");
    expect(graph.nodes.map((node) => node.id)).toEqual(["N1", "N2", "U1", "U2"]);
    expect(graph.nodes.filter((node) => node.type === "note")).toHaveLength(2);
  });

  it("rejects invalid operator input and agent-owned nodes", async () => {
    const tasks = service();
    await tasks.createTask(config());
    const events = await tasks.eventStore("task-1");
    await events.append("root", [
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "扫描" } },
    ]);

    await expect(
      tasks.createUserNode("task-1", "root", { anchor: "N1", type: "exploit" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      tasks.createUserNode("task-1", "root", { anchor: "N1", refs: ["other/N1"] }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      tasks.createUserNode("task-1", "root", { anchor: "N1", refs: ["N9"] }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      tasks.createUserNode("task-1", "root", { anchor: "N9", lines: ["无绑定"] }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      tasks.createUserNode("task-1", "root", { anchor: "N1", refs: ["N1"] }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      tasks.updateUserNode("task-1", "root", "N1", { lines: ["改名"] }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      tasks.updateUserNode("task-1", "root", "U9", { lines: ["不存在"] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(tasks.updateUserNode("task-1", "root", "N1", {})).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });

    const note = await tasks.createUserNode("task-1", "root", { anchor: "N1", lines: ["自引用"] });
    await expect(
      tasks.updateUserNode("task-1", "root", note.node.id, { refs: [note.node.id] }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("persists operator drag positions and overlays them on layout", async () => {
    const tasks = service();
    await tasks.createTask(config());
    const events = await tasks.eventStore("task-1");
    await events.append("root", [
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "扫描" } },
    ]);
    await tasks.createUserNode("task-1", "root", { anchor: "N1", lines: ["人工备注"] });
    await tasks.layout("task-1", "root");

    const moved = await tasks.setUserNodePosition("task-1", "root", "U1", { x: 42, y: 84 });
    expect(moved).toEqual({ chain: "root", node: "U1", position: { x: 42, y: 84 } });

    const layout = await tasks.layout("task-1", "root");
    expect(layout.revision).toBe(2);
    expect(layout.nodes.find((node) => node.id === "U1")).toMatchObject({ x: 42, y: 84 });
    expect(await readdir(join(root, "task-1", "layout"))).toEqual(
      expect.arrayContaining(["root.json", "root.user.json"]),
    );

    await events.append("root", [
      { op: "node.add", data: { id: "N2", type: "observation", status: "success", title: "扫描" } },
    ]);
    await expect(
      tasks.setUserNodePosition("task-1", "root", "N2", { x: 1, y: 2 }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      tasks.setUserNodePosition("task-1", "root", "U1", { x: Number.NaN, y: 2 }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      tasks.setUserNodePosition("task-1", "root", "U9", { x: 1, y: 2 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("reports empty artifacts and reports", async () => {
    const tasks = service();
    await tasks.createTask(config());

    expect(await tasks.artifacts("task-1")).toEqual({ taskId: "task-1", artifacts: [] });
    expect(await tasks.reports("task-1")).toEqual({ summary: null, vulnerabilities: [] });
  });
});
