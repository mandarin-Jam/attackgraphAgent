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
      chains: async () => [{ chain: "root" }],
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
      { chain: "root" },
    ]);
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
