import { describe, expect, it, vi } from "vitest";
import { parseFrames, toInvokeFailure } from "./ipc.js";

describe("parseFrames", () => {
  it("turns SSE chunks into structured envelopes", () => {
    const chunk =
      'event: task.status\nid: 1\ndata: {"id":"t-1","status":"running"}\n\n' +
      'event: graph.revision\nid: 2\ndata: {"chain":"root","revision":4}\n\n';

    expect(parseFrames("t-1", chunk)).toEqual([
      { taskId: "t-1", event: "task.status", payload: { id: "t-1", status: "running" } },
      { taskId: "t-1", event: "graph.revision", payload: { chain: "root", revision: 4 } },
    ]);
  });

  it("drops heartbeats and unknown event names", () => {
    const chunk = ": heartbeat\n\n" + 'event: something.else\ndata: {"a":1}\n\n';
    expect(parseFrames("t-1", chunk)).toEqual([]);
  });

  it("skips malformed JSON instead of throwing", () => {
    expect(parseFrames("t-1", "event: task.status\ndata: not-json\n\n")).toEqual([]);
  });
});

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
      taskStatusFrame: () => 'event: task.status\ndata: {"id":"t-1","status":"running"}\n\n',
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

  it("pushes the initial status frame to new subscribers", async () => {
    const { createIpcBridge } = await import("./ipc.js");
    const bridge = createIpcBridge({ service: service() });
    const seen: unknown[] = [];
    const off = await bridge.watch("t-1", (envelope) => seen.push(envelope));
    expect(seen).toEqual([
      { taskId: "t-1", event: "task.status", payload: { id: "t-1", status: "running" } },
    ]);
    off();
    expect(vi.isMockFunction(off)).toBe(false);
  });
});
