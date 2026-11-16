import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskConfigFile } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type StartedHttpServer, startHttpServer } from "./http.js";
import { TaskService } from "./task-service.js";

interface JsonResponse {
  status: number;
  headers: Headers;
  text: string;
  body: unknown;
}

let root: string;
let service: TaskService;
let started: StartedHttpServer;
let id: number;

const config: TaskConfigFile = {
  version: 1,
  task: {
    name: "example.com",
    targets: ["https://example.com"],
    mode: "single",
    model: "provider/model",
  },
};

async function call(path: string, init: RequestInit = {}): Promise<JsonResponse> {
  const response = await fetch(`${started.url}${path}`, init);
  const text = await response.text();
  const isJson = response.headers.get("content-type")?.includes("application/json") ?? false;
  return {
    status: response.status,
    headers: response.headers,
    text,
    body: text.length === 0 || !isJson ? null : JSON.parse(text),
  };
}

async function createTask(): Promise<string> {
  const response = await call("/api/tasks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(config),
  });
  expect(response.status).toBe(201);
  return (response.body as { id: string }).id;
}

beforeEach(async () => {
  root = join(
    tmpdir(),
    `attackgraph-svc3-http-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  id = 0;
  service = new TaskService({
    runsRoot: root,
    now: () => new Date("2026-11-14T00:00:00.000Z"),
    idFactory: () => `task-${++id}`,
  });
  started = await startHttpServer(service, {
    port: 0,
    modelCatalog: async () => ({
      models: [{ value: "deepseek/deepseek-chat", provider: "deepseek", model: "deepseek-chat" }],
      errors: [],
    }),
  });
});

afterEach(async () => {
  await started.close();
  await rm(root, { recursive: true, force: true });
});

describe("HTTP task API", () => {
  it("reports health", async () => {
    await expect(call("/api/health")).resolves.toMatchObject({
      status: 200,
      body: { status: "ok" },
    });
  });

  it("lists models discovered from the provider address", async () => {
    await expect(call("/api/models")).resolves.toMatchObject({
      status: 200,
      body: {
        models: [{ value: "deepseek/deepseek-chat", provider: "deepseek", model: "deepseek-chat" }],
        errors: [],
      },
    });
  });

  it("creates, lists, and fetches tasks", async () => {
    const taskId = await createTask();

    const list = await call("/api/tasks");
    expect(list.status).toBe(200);
    expect((list.body as { tasks: unknown[] }).tasks).toHaveLength(1);

    const task = await call(`/api/tasks/${taskId}`);
    expect(task.status).toBe(200);
    expect(task.body).toMatchObject({ id: taskId, status: "running" });
  });

  it("rejects malformed bodies and invalid configs", async () => {
    const badJson = await call("/api/tasks", { method: "POST", body: "{" });
    expect(badJson.status).toBe(400);
    expect(badJson.body).toMatchObject({ error: { code: "VALIDATION_ERROR" } });

    const invalid = await call("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: 1, task: { name: "" } }),
    });
    expect(invalid.status).toBe(400);
  });

  it("pauses, resumes, and cancels tasks", async () => {
    const taskId = await createTask();

    // Creation starts the task immediately, so the first pause is valid.
    expect((await call(`/api/tasks/${taskId}/pause`, { method: "POST" })).body).toMatchObject({
      status: "paused",
      pauseReason: "user",
    });
    expect((await call(`/api/tasks/${taskId}/resume`, { method: "POST" })).body).toMatchObject({
      status: "running",
    });
    expect((await call(`/api/tasks/${taskId}/pause`, { method: "POST" })).body).toMatchObject({
      status: "paused",
      pauseReason: "user",
    });
    expect((await call(`/api/tasks/${taskId}/resume`, { method: "POST" })).body).toMatchObject({
      status: "running",
    });
    expect((await call(`/api/tasks/${taskId}/cancel`, { method: "POST" })).body).toMatchObject({
      status: "cancelled",
    });
  });

  it("deletes tasks and their run directories", async () => {
    const first = await createTask();
    const second = await createTask();

    expect((await call(`/api/tasks/${first}`, { method: "DELETE" })).status).toBe(204);
    await expect(readdir(join(root, first))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await call(`/api/tasks/${first}`)).status).toBe(404);

    expect((await call(`/api/tasks/${second}`, { method: "DELETE" })).status).toBe(204);
    await expect(readdir(join(root, second))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("returns 404 for unknown routes and tasks", async () => {
    expect((await call("/api/nope")).status).toBe(404);
    expect((await call("/api/tasks/missing")).status).toBe(404);
  });
});

describe("HTTP graph endpoints", () => {
  it("serves graph, chains, layout, and SVG", async () => {
    const taskId = await createTask();
    const events = await service.eventStore(taskId);
    await events.append("root", [
      { op: "chain.create", data: { title: "Root" } },
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "one" } },
      { op: "node.add", data: { id: "N2", type: "action", status: "running", title: "two" } },
      { op: "edge.add", data: { from: "N1", to: "N2" } },
    ]);

    const graph = await call(`/api/tasks/${taskId}/chains/root/graph`);
    expect(graph.status).toBe(200);
    expect(graph.body).toMatchObject({ chain: "root", revision: 4 });

    const chains = await call(`/api/tasks/${taskId}/chains`);
    expect(
      (chains.body as { chains: Array<{ chain: string; nodeCount: number }> }).chains[0],
    ).toMatchObject({ chain: "root", nodeCount: 2 });

    const layout = await call(`/api/tasks/${taskId}/chains/root/layout`);
    expect((layout.body as { nodes: unknown[] }).nodes).toHaveLength(2);

    const svg = await call(`/api/tasks/${taskId}/chains/root/svg`);
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toContain("image/svg+xml");
    expect(svg.text).toContain('data-id="N1"');

    expect((await call(`/api/tasks/${taskId}/chains/root/svg?rev=99`)).status).toBe(409);
    expect((await call(`/api/tasks/${taskId}/chains/root/svg?rev=x`)).status).toBe(400);
    expect((await call(`/api/tasks/${taskId}/chains/nope/graph`)).status).toBe(404);
  });

  it("creates and updates operator nodes over HTTP", async () => {
    const taskId = await createTask();
    const base = `/api/tasks/${taskId}/chains/root/nodes`;
    await (await service.eventStore(taskId)).append("root", [
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "扫描" } },
    ]);

    const created = await call(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ anchor: "N1", lines: ["待验证"] }),
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      chain: "root",
      revision: 2,
      node: {
        id: "U1",
        type: "note",
        status: "ready",
        title: "待验证",
        anchor: "N1",
      },
    });

    const moved = await call(`${base}/U1/position`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x: 120, y: 80 }),
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toEqual({
      chain: "root",
      node: "U1",
      position: { x: 120, y: 80 },
    });
    const layout = await call(`/api/tasks/${taskId}/chains/root/layout`);
    const layoutNote = (
      layout.body as {
        nodes: Array<{ id: string; x: number; y: number; width: number }>;
      }
    ).nodes.find((node) => node.id === "U1");
    // Automatic placement owns notes; a legacy drag position must not win.
    expect(layoutNote).toBeDefined();
    expect(layoutNote).not.toMatchObject({ x: 120, y: 80 });

    const badPosition = await call(`${base}/U1/position`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x: 1 }),
    });
    expect(badPosition.status).toBe(400);

    const bad = await call(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ anchor: "N1", type: "observation" }),
    });
    expect(bad.status).toBe(400);
    expect(
      (
        await call(`/api/tasks/${taskId}/chains/nope/nodes`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ anchor: "N1" }),
        })
      ).status,
    ).toBe(404);
  });

  it("serves artifacts and reports", async () => {
    const taskId = await createTask();
    const artifacts = await call(`/api/tasks/${taskId}/artifacts`);
    expect(artifacts.body).toEqual({ taskId, artifacts: [] });

    const reports = await call(`/api/tasks/${taskId}/reports`);
    expect(reports.body).toEqual({ summary: null, vulnerabilities: [] });
  });
});

describe("HTTP SSE", () => {
  it("pushes task status and graph revision notifications", async () => {
    const taskId = await createTask();
    const controller = new AbortController();
    const response = await fetch(`${started.url}/api/tasks/${taskId}/stream`, {
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("missing response body");
    const decoder = new TextDecoder();
    let text = "";

    const readUntil = async (predicate: (value: string) => boolean): Promise<void> => {
      const deadline = Date.now() + 3_000;
      while (!predicate(text)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`SSE timeout; received: ${text}`);
        const read = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error("SSE read timeout")), remaining),
          ),
        ]);
        if (read.done) throw new Error(`SSE closed; received: ${text}`);
        text += decoder.decode(read.value, { stream: true });
      }
    };

    try {
      await readUntil((value) => value.includes('"status":"running"'));
      await call(`/api/tasks/${taskId}/pause`, { method: "POST" });
      await readUntil((value) => value.includes('"status":"paused"'));

      const events = await service.eventStore(taskId);
      await events.append("root", [
        {
          op: "node.add",
          data: { id: "N1", type: "observation", status: "success", title: "one" },
        },
      ]);
      await readUntil((value) => value.includes("event: graph.revision"));

      expect(text).toContain('"chain":"root","revision":1');
    } finally {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
  });
});

describe("static UI hosting", () => {
  it("serves the SPA and keeps /api routes ahead of static files", async () => {
    const uiDir = join(root, "web");
    await mkdir(join(uiDir, "assets"), { recursive: true });
    await mkdir(join(uiDir, "api"), { recursive: true });
    await writeFile(join(uiDir, "index.html"), '<div id="root"></div>');
    await writeFile(join(uiDir, "assets", "app.js"), "app();");
    await writeFile(join(uiDir, "api", "health"), "shadowed");

    await started.close();
    started = await startHttpServer(service, { port: 0, uiDir });

    const index = await call("/");
    expect(index.status).toBe(200);
    expect(index.text).toContain('id="root"');

    const asset = await call("/assets/app.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("text/javascript");

    await expect(call("/api/health")).resolves.toMatchObject({
      status: 200,
      body: { status: "ok" },
    });
    const missingApi = await call("/api/nope");
    expect(missingApi.status).toBe(404);
    expect(missingApi.body).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});
