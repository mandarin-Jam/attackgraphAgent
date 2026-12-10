import type { AttackgraphEventEnvelope } from "@attackgraph/ipc";
import { describe, expect, it, vi } from "vitest";
import type { IpcTransport, TaskEventSink } from "./client.js";
import { ApiClientError, AttackgraphApiClient } from "./client.js";

/** 记录频道与入参的假传输层。 */
function fakeTransport(
  handler: (channel: string, input: unknown) => unknown = () => undefined,
): IpcTransport & { calls: { channel: string; input: unknown }[] } {
  const calls: { channel: string; input: unknown }[] = [];
  return {
    calls,
    invoke: vi.fn(async (channel: string, input?: unknown) => {
      calls.push({ channel, input });
      return handler(channel, input);
    }),
    subscribe: vi.fn(() => () => undefined),
  };
}

describe("AttackgraphApiClient", () => {
  it("routes task reads through IPC channels", async () => {
    const transport = fakeTransport((channel) => {
      if (channel === "attackgraph:tasks:list") return [{ id: "t-1" }];
      if (channel === "attackgraph:tasks:get") return { id: "t-1" };
      return undefined;
    });
    const client = new AttackgraphApiClient({ transport });

    await expect(client.listTasks()).resolves.toEqual([{ id: "t-1" }]);
    expect(transport.calls[0]).toEqual({ channel: "attackgraph:tasks:list", input: undefined });

    await client.getTask("a b/c");
    expect(transport.calls[1]).toEqual({
      channel: "attackgraph:tasks:get",
      input: { taskId: "a b/c" },
    });
  });

  it("posts task configs and task actions", async () => {
    const transport = fakeTransport(() => ({ id: "t-1", status: "paused" }));
    const client = new AttackgraphApiClient({ transport });

    await client.pauseTask("t-1");
    expect(transport.calls[0]).toEqual({
      channel: "attackgraph:tasks:pause",
      input: { taskId: "t-1" },
    });

    const spec = { name: "评估", targets: ["https://example.com"], model: "gpt-4.1" };
    await client.createTask(spec);
    expect(transport.calls.at(-1)).toEqual({
      channel: "attackgraph:tasks:create",
      input: { spec },
    });

    await client.createTask(spec, { start: false });
    expect(transport.calls.at(-1)).toEqual({
      channel: "attackgraph:tasks:create",
      input: { spec, start: false },
    });

    await client.startTask("t-1");
    expect(transport.calls.at(-1)).toEqual({
      channel: "attackgraph:tasks:start",
      input: { taskId: "t-1" },
    });

    await client.archiveTask("t-1");
    expect(transport.calls.at(-1)).toEqual({
      channel: "attackgraph:tasks:archive",
      input: { taskId: "t-1" },
    });

    await client.cancelTask("t-1");
    expect(transport.calls.at(-1)).toEqual({
      channel: "attackgraph:tasks:cancel",
      input: { taskId: "t-1" },
    });
  });

  it("passes attachment host paths to the main process", async () => {
    const transport = fakeTransport(() => ({ taskId: "t-1", attachments: [] }));
    const client = new AttackgraphApiClient({ transport });

    await client.attachFiles("t-1", ["C:\\a\\b.txt"]);
    expect(transport.calls[0]).toEqual({
      channel: "attackgraph:tasks:attach",
      input: { taskId: "t-1", paths: ["C:\\a\\b.txt"] },
    });
  });

  it("returns no picked files when the transport lacks a picker", async () => {
    const client = new AttackgraphApiClient({ transport: fakeTransport() });
    await expect(client.pickAttachments()).resolves.toEqual([]);
  });

  it("maps IPC failures to ApiClientError", async () => {
    const transport = fakeTransport(() => {
      throw Object.assign(new Error("任务不存在"), {
        name: "ApiClientError",
        code: "NOT_FOUND",
        details: { id: "missing" },
      });
    });
    const client = new AttackgraphApiClient({ transport });

    const error = await client.getTask("missing").catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({
      code: "NOT_FOUND",
      message: "任务不存在",
      details: { id: "missing" },
    });
  });

  it("wraps non-structured transport errors", async () => {
    const transport = fakeTransport(() => {
      throw new Error("ipc broken");
    });
    const client = new AttackgraphApiClient({ transport });

    const error = await client.health().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiClientError);
    expect((error as ApiClientError).code).toBe("IPC_ERROR");
    expect((error as ApiClientError).message).toBe("ipc broken");
  });

  it("passes ids through verbatim and requests SVG by revision", async () => {
    const transport = fakeTransport(() => "<svg />");
    const client = new AttackgraphApiClient({ transport });

    await expect(client.deleteTask("t 1")).resolves.toBe("<svg />");
    expect(transport.calls[0]).toEqual({
      channel: "attackgraph:tasks:delete",
      input: { taskId: "t 1" },
    });

    await client.svg("t-1", "chain/a", 7);
    expect(transport.calls[1]).toEqual({
      channel: "attackgraph:chains:svg",
      input: { taskId: "t-1", chain: "chain/a", revision: 7 },
    });
  });

  it("fails loudly when no desktop bridge exists", () => {
    expect(() => new AttackgraphApiClient()).toThrow(ApiClientError);
  });

  it("subscribes task events through the transport", () => {
    const transport = fakeTransport();
    const client = new AttackgraphApiClient({ transport });
    const off = client.watchTask("t-1", () => undefined);
    expect(transport.subscribe).toHaveBeenCalledWith("t-1", expect.any(Function));
    expect(typeof off).toBe("function");
  });

  it("forwards only progress events to the progress subscriber", () => {
    let deliver: TaskEventSink | undefined;
    const transport = fakeTransport();
    transport.subscribe = vi.fn((_taskId: string, handler: TaskEventSink) => {
      deliver = handler;
      return () => undefined;
    });
    const client = new AttackgraphApiClient({ transport });
    const received: string[] = [];
    client.subscribeProgress("t-1", (progress) => {
      received.push(progress.event);
    });

    // Only envelopes shaped like `AttackgraphEventEnvelope` reach the handler.
    deliver?.({
      taskId: "t-1",
      event: "task.status",
      payload: { status: "paused" },
    } as unknown as AttackgraphEventEnvelope);
    deliver?.({
      taskId: "t-1",
      event: "agent.activity",
      payload: { kind: "tool_start", tool: "shell" },
    } as unknown as AttackgraphEventEnvelope);
    deliver?.({
      taskId: "t-1",
      event: "graph.progress",
      payload: { chain: "composer", revision: 1, nodeId: "N1", status: "running", title: "x" },
    } as unknown as AttackgraphEventEnvelope);

    expect(received).toEqual(["agent.activity", "graph.progress"]);
  });
});
