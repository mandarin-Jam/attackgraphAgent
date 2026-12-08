import { afterEach, describe, expect, it, vi } from "vitest";
import { toInvokeFailure } from "./ipc.js";

describe("toInvokeFailure", () => {
  it("keeps the attackgraph error code", () => {
    const failure = toInvokeFailure(
      Object.assign(new Error("任务不存在"), {
        name: "AttackgraphError",
        code: "NOT_FOUND",
        toJSON: () => ({ code: "NOT_FOUND", message: "任务不存在" }),
      }),
    );
    expect(failure).toMatchObject({ code: "INTERNAL_ERROR", message: "任务不存在" });
  });

  it("wraps plain errors as INTERNAL_ERROR", () => {
    expect(toInvokeFailure(new Error("boom"))).toEqual({
      __attackgraphError: true,
      code: "INTERNAL_ERROR",
      message: "boom",
    });
  });

  it("stringifies non-error throwables", () => {
    expect(toInvokeFailure("nope").message).toBe("nope");
  });
});

describe("createIpcBridge", () => {
  const service = () =>
    ({
      listTasks: () => [{ id: "t-1" }],
      getTask: (id: string) => ({ id }),
      chains: async () => [{ chain: "composer" }],
      taskStatusFrame: () => ({
        event: "task.status",
        payload: { id: "t-1", status: "running" },
      }),
      hub: { subscribe: () => () => undefined },
    }) as never;

  it("dispatches known channels", async () => {
    const { createIpcBridge } = await import("./ipc.js");
    const bridge = createIpcBridge({ service: service() });
    await expect(bridge.invoke("attackgraph:tasks:list", undefined as never)).resolves.toEqual([
      { id: "t-1" },
    ]);
    await expect(bridge.invoke("attackgraph:chains:list", { taskId: "t-1" })).resolves.toEqual([
      { chain: "composer" },
    ]);
  });

  it("forwards attachment uploads to the service", async () => {
    const attachFiles = vi.fn(async () => [
      { name: "a.txt", bytes: 1, containerPath: "/workspace/attachments/a.txt" },
    ]);
    const { createIpcBridge } = await import("./ipc.js");
    const bridge = createIpcBridge({ service: { ...(service() as object), attachFiles } as never });

    const files = [{ name: "a.txt", content: "x", encoding: "utf8" as const }];
    await expect(
      bridge.invoke("attackgraph:tasks:attach", { taskId: "t-1", files }),
    ).resolves.toEqual({
      taskId: "t-1",
      attachments: [{ name: "a.txt", bytes: 1, containerPath: "/workspace/attachments/a.txt" }],
    });
    expect(attachFiles).toHaveBeenCalledWith({ taskId: "t-1", files });
  });

  it("routes the archive channel to the service", async () => {
    const archiveTask = vi.fn(async (id: string) => ({ id, status: "archived" }));
    const { createIpcBridge } = await import("./ipc.js");
    const bridge = createIpcBridge({
      service: { ...(service() as object), archiveTask } as never,
    });
    await expect(bridge.invoke("attackgraph:tasks:archive", { taskId: "t-1" })).resolves.toEqual({
      id: "t-1",
      status: "archived",
    });
    expect(archiveTask).toHaveBeenCalledWith("t-1");
  });

  it("creates without starting when start:false, then starts on request", async () => {
    const created = { id: "t-9", status: "pending" };
    const startTask = vi.fn(async () => ({ id: "t-9", status: "running" }));
    const createTask = vi.fn(async () => created);
    const { createIpcBridge } = await import("./ipc.js");
    const bridge = createIpcBridge({
      service: { ...(service() as object), createTask, startTask } as never,
    });

    const spec = { name: "n", targets: ["a"], model: "m" };
    await expect(
      bridge.invoke("attackgraph:tasks:create", { spec, start: false }),
    ).resolves.toEqual(created);
    expect(createTask).toHaveBeenCalledWith(spec);
    expect(startTask).not.toHaveBeenCalled();

    await expect(
      bridge.invoke("attackgraph:tasks:start", { taskId: "t-9" }),
    ).resolves.toMatchObject({ status: "running" });
  });

  it("still accepts a bare task spec and starts it", async () => {
    const created = { id: "t-9", status: "pending" };
    const startTask = vi.fn(async () => ({ id: "t-9", status: "running" }));
    const { createIpcBridge } = await import("./ipc.js");
    const bridge = createIpcBridge({
      service: {
        ...(service() as object),
        createTask: vi.fn(async () => created),
        startTask,
      } as never,
    });

    await bridge.invoke("attackgraph:tasks:create", {
      name: "n",
      targets: ["a"],
      model: "m",
    } as never);
    expect(startTask).toHaveBeenCalledWith("t-9");
  });

  it("rejects attachment uploads without a files array", async () => {
    const { createIpcBridge } = await import("./ipc.js");
    const bridge = createIpcBridge({ service: service() });
    await expect(
      bridge.invoke("attackgraph:tasks:attach", { taskId: "t-1" } as never),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("rejects config access when no store is provided", async () => {
    const { createIpcBridge } = await import("./ipc.js");
    const bridge = createIpcBridge({ service: service() });
    await expect(bridge.invoke("attackgraph:config:read", undefined as never)).rejects.toThrow(
      /config endpoint disabled/,
    );
  });

  it("rejects unknown channels", async () => {
    const { createIpcBridge } = await import("./ipc.js");
    const bridge = createIpcBridge({ service: service() });
    await expect(bridge.invoke("attackgraph:nope" as never, undefined as never)).rejects.toThrow(
      /未知的 IPC 通道/,
    );
  });

  it("appends, lists, and clears application logs", async () => {
    const { AppLogger } = await import("./app-logger.js");
    const { createIpcBridge } = await import("./ipc.js");
    const logger = new AppLogger();
    const bridge = createIpcBridge({ service: service(), logger });

    const record = {
      id: "ui-1",
      at: "2026-12-06T10:00:00.000Z",
      level: "warn" as const,
      scope: "ipc",
      message: "桥接超时",
      source: "ui" as const,
    };
    await expect(bridge.invoke("attackgraph:logs:append", record)).resolves.toEqual({
      accepted: true,
    });
    await expect(
      bridge.invoke("attackgraph:logs:list", { level: "warn" } as never),
    ).resolves.toMatchObject([{ id: "ui-1", level: "warn" }]);

    await expect(bridge.invoke("attackgraph:logs:clear", undefined as never)).resolves.toEqual({
      cleared: true,
    });
    await expect(bridge.invoke("attackgraph:logs:list", {} as never)).resolves.toEqual([]);
  });

  it("reads the live config store for model discovery", async () => {
    let config: unknown = {};
    const store = {
      read: async () => ({}) as never,
      update: async () => ({}) as never,
      providerSettings: async () => config as never,
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [{ id: "m1" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { createIpcBridge } = await import("./ipc.js");
    const bridge = createIpcBridge({ service: service(), configStore: store });

    const before = await bridge.invoke("attackgraph:models", undefined as never);
    expect(before.models).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    config = { model: { provider: "deepseek", api_key: "k" } };
    const after = await bridge.invoke("attackgraph:models", undefined as never);
    expect(after.models.map((model) => model.value)).toEqual(["deepseek/m1"]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pushes the initial status event to new subscribers", async () => {
    const { createIpcBridge } = await import("./ipc.js");
    const bridge = createIpcBridge({ service: service() });
    const seen: unknown[] = [];
    const off = await bridge.watch("t-1", (envelope) => seen.push(envelope));
    expect(seen).toEqual([
      { taskId: "t-1", event: "task.status", payload: { id: "t-1", status: "running" } },
    ]);
    off();
  });
});
