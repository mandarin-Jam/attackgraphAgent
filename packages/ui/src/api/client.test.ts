import { describe, expect, it, vi } from "vitest";
import { ApiClientError, AttackgraphApiClient } from "./client.js";

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("AttackgraphApiClient", () => {
  it("unwraps task lists and encodes ids", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ tasks: [{ id: "t-1" }] }),
    );
    const client = new AttackgraphApiClient({
      baseUrl: "http://127.0.0.1:8787/",
      fetch: fetchImpl as unknown as typeof fetch,
    });

    await expect(client.listTasks()).resolves.toEqual([{ id: "t-1" }]);
    expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:8787/api/tasks", {
      headers: { accept: "application/json" },
    });

    await client.getTask("a b/c");
    expect(fetchImpl.mock.calls.at(-1)?.[0]).toBe("http://127.0.0.1:8787/api/tasks/a%20b%2Fc");
  });

  it("posts task configs and task actions", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ id: "t-1", status: "paused" }),
    );
    const client = new AttackgraphApiClient({ fetch: fetchImpl as unknown as typeof fetch });

    await client.pauseTask("t-1");
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("/api/tasks/t-1/pause");
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });

    await client.createTask({
      version: 1,
      task: {
        name: "评估",
        targets: ["https://example.com"],
        mode: "single",
        model: "gpt-4.1",
      },
    });
    const [url, init] = fetchImpl.mock.calls.at(-1) ?? [];
    expect(url).toBe("/api/tasks");
    expect(init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    expect(JSON.parse(String(init?.body))).toMatchObject({ task: { name: "评估" } });
  });

  it("reads and updates global profiles", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ profiles: { fast: { budget: { max_usd: 5, max_turns: 40 } } }, limits: {} }),
    );
    const client = new AttackgraphApiClient({ fetch: fetchImpl as unknown as typeof fetch });

    await expect(client.config()).resolves.toMatchObject({ profiles: { fast: {} } });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("/api/config");

    await client.updateProfiles({ deep: { concurrency: { max_agents: 2, max_sandboxes: 1 } } });
    const [url, init] = fetchImpl.mock.calls.at(-1) ?? [];
    expect(url).toBe("/api/config/profiles");
    expect(init).toMatchObject({
      method: "PUT",
      headers: { "content-type": "application/json" },
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      profiles: { deep: { concurrency: { max_agents: 2, max_sandboxes: 1 } } },
    });
  });

  it("maps error payloads to ApiClientError", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      jsonResponse(
        { error: { code: "NOT_FOUND", message: "任务不存在", details: { id: "missing" } } },
        404,
      ),
    );
    const client = new AttackgraphApiClient({ fetch: fetchImpl as unknown as typeof fetch });

    const error = await client.getTask("missing").catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({
      status: 404,
      code: "NOT_FOUND",
      message: "任务不存在",
      details: { id: "missing" },
    });
  });

  it("falls back to a status message for non-JSON errors", async () => {
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response("bad gateway", { status: 502 }),
    );
    const client = new AttackgraphApiClient({ fetch: fetchImpl as unknown as typeof fetch });

    const error = await client.health().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiClientError);
    expect((error as ApiClientError).message).toContain("502");
  });

  it("handles 204 responses and builds revision-pinned SVG URLs", async () => {
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(null, { status: 204 }),
    );
    const client = new AttackgraphApiClient({
      baseUrl: "http://localhost:8787",
      fetch: fetchImpl as unknown as typeof fetch,
    });

    await expect(client.deleteTask("t 1", { deleteRun: true })).resolves.toBeUndefined();
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      "http://localhost:8787/api/tasks/t%201?deleteRun=true",
    );
    expect(client.svgUrl("t-1", "chain/a", 7)).toBe(
      "http://localhost:8787/api/tasks/t-1/chains/chain%2Fa/svg?rev=7",
    );
    expect(client.taskStreamUrl("t-1")).toBe("http://localhost:8787/api/tasks/t-1/stream");
  });
});
