import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskConfigFile } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isLoopbackHost, type StartedHttpServer, startHttpServer } from "./http.js";
import { TaskService } from "./task-service.js";

/** SVC-7: HTTP contract tests for status codes, headers, and loopback binding. */

let root: string;
let service: TaskService;
let started: StartedHttpServer;

const config: TaskConfigFile = {
  version: 1,
  task: {
    name: "contract.example",
    targets: ["https://contract.example"],
    mode: "single",
    model: "fake-model",
  },
};

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${started.url}${path}`, init);
}

beforeEach(async () => {
  root = join(
    tmpdir(),
    `attackgraph-contract-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  service = new TaskService({ runsRoot: root, now: () => new Date("2026-11-14T00:00:00.000Z") });
  await service.init();
  started = await startHttpServer(service, { port: 0 });
});

afterEach(async () => {
  await started.close();
  await service.stop();
  await rm(root, { recursive: true, force: true });
});

describe("loopback binding", () => {
  it("recognizes loopback hosts", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.10.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.10")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);
  });

  it("refuses to listen on a non-loopback interface", async () => {
    await expect(startHttpServer(service, { host: "0.0.0.0", port: 0 })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { host: "0.0.0.0" },
    });
  });
});

describe("HTTP status contract", () => {
  it("returns JSON with no-store for reads and 201 on create", async () => {
    const created = await call("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(config),
    });
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    expect(created.headers.get("content-type")).toContain("application/json");

    const list = await call("/api/tasks");
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ tasks: [{ name: "contract.example" }] });
  });

  it("maps malformed bodies, missing tasks, and invalid states to 400/404/409", async () => {
    const malformed = await call("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });

    const missing = await call("/api/tasks/missing");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "NOT_FOUND" } });

    const created = await call("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(config),
    });
    const task = (await created.json()) as { id: string };
    await call(`/api/tasks/${task.id}/cancel`, { method: "POST" });
    const invalid = await call(`/api/tasks/${task.id}/pause`, { method: "POST" });
    expect(invalid.status).toBe(409);
    expect(await invalid.json()).toMatchObject({ error: { code: "INVALID_STATE" } });
  });

  it("returns 204 for deletes and rejects unknown methods/routes", async () => {
    const created = await call("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(config),
    });
    const task = (await created.json()) as { id: string };

    const deleted = await call(`/api/tasks/${task.id}?deleteRun=true`, { method: "DELETE" });
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe("");

    expect((await call(`/api/tasks/${task.id}`, { method: "PATCH" })).status).toBe(404);
    expect((await call("/api/other")).status).toBe(404);
  });

  it("frames SSE events with event, id, and JSON data", async () => {
    const created = await call("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(config),
    });
    const task = (await created.json()) as { id: string };

    const controller = new AbortController();
    const stream = await call(`/api/tasks/${task.id}/stream`, { signal: controller.signal });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const reader = stream.body?.getReader();
    const first = await reader?.read();
    controller.abort();
    const text = new TextDecoder().decode(first?.value);
    expect(text).toContain("event: task.status");
    expect(text).toContain("id: 0");
    expect(text).toMatch(/data: \{"id":"[^"]+","status":"pending"\}/);
  });
});
