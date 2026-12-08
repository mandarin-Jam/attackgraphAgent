import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NewEventInput } from "@attackgraph/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskEventStore } from "./event-store.js";

let root: string;
let path: string;
let time: number;

function nodeAdd(id: string): NewEventInput {
  return {
    op: "node.add",
    data: { id, type: "fact", status: "success", title: `node ${id}` },
  };
}

async function store(
  options: { onRevision?: (chain: string, revision: number) => void } = {},
): Promise<TaskEventStore> {
  return TaskEventStore.open({
    filePath: path,
    agent: "claude",
    now: () => new Date(Date.UTC(2026, 10, 14, 0, 0, time++)).toISOString(),
    ...(options.onRevision === undefined ? {} : { onRevision: options.onRevision }),
  });
}

async function fileLines(): Promise<number> {
  const text = await readFile(path, "utf8");
  return text.length === 0 ? 0 : text.trimEnd().split("\n").length;
}

beforeEach(() => {
  root = join(tmpdir(), `attackgraph-svc2-${process.pid}-${Math.random().toString(16).slice(2)}`);
  path = join(root, "events.jsonl");
  time = 0;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("TaskEventStore.append", () => {
  it("assigns monotonic seq and persists JSONL", async () => {
    const events = await store();
    const result = await events.append("composer", [
      { op: "chain.create", data: { title: "Composer" } },
      nodeAdd("N1"),
    ]);

    expect(result).toMatchObject({ revision: 2, duplicates: 0 });
    expect(result.applied.map((event) => event.seq)).toEqual([1, 2]);
    expect(await fileLines()).toBe(2);

    const projection = events.projectionOf("composer");
    expect(projection.revision).toBe(2);
    expect(projection.title).toBe("Composer");
    expect(projection.nodes.map((node) => node.id)).toEqual(["N1"]);
  });

  it("keeps independent seq per chain in one task file", async () => {
    const events = await store();
    await events.append("composer", [nodeAdd("N1")]);
    await events.append("sub", [nodeAdd("N7")]);
    await events.append("composer", [nodeAdd("N2")]);

    expect(events.revisionOf("composer")).toBe(2);
    expect(events.revisionOf("sub")).toBe(1);
    expect(await fileLines()).toBe(3);

    const reloaded = await store();
    expect(reloaded.chainNames()).toEqual(["composer", "sub"]);
    expect(reloaded.revisionOf("composer")).toBe(2);
    expect(reloaded.revisionOf("sub")).toBe(1);
    expect(reloaded.projectionOf("sub").nodes.map((node) => node.id)).toEqual(["N7"]);
  });

  it("rejects an invalid batch atomically", async () => {
    const events = await store();
    await events.append("composer", [nodeAdd("N1")]);

    await expect(
      events.append("composer", [
        { op: "edge.add", data: { from: "N1", to: "N9", kind: "success", style: "" } },
      ]),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    expect(events.revisionOf("composer")).toBe(1);
    expect(events.projectionOf("composer").edges).toEqual([]);
    expect(await fileLines()).toBe(1);

    const retry = await events.append("composer", [nodeAdd("N2")]);
    expect(retry.applied[0]?.seq).toBe(2);
  });

  it("deduplicates client_event_id without appending", async () => {
    const events = await store();
    const input = { ...nodeAdd("N1"), client_event_id: "client-1" };

    const first = await events.append("composer", [input]);
    const second = await events.append("composer", [input]);

    expect(first.applied).toHaveLength(1);
    expect(second).toMatchObject({ revision: 1, duplicates: 1 });
    expect(second.applied).toHaveLength(0);
    expect(await fileLines()).toBe(1);
  });

  it("serializes concurrent appends without losing events", async () => {
    const events = await store();
    const inputs = Array.from({ length: 20 }, (_value, index) => nodeAdd(`N${index + 1}`));

    const results = await Promise.all(inputs.map((input) => events.append("composer", [input])));

    expect(results.map((result) => result.revision).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_value, index) => index + 1),
    );
    expect(events.projectionOf("composer").nodes).toHaveLength(20);
    expect(await fileLines()).toBe(20);
  });

  it("returns the current revision for an empty batch", async () => {
    const events = await store();
    await events.append("composer", [nodeAdd("N1")]);
    expect(await events.append("composer", [])).toMatchObject({ revision: 1, applied: [] });
  });

  it("rejects invalid chain names", async () => {
    const events = await store();
    await expect(events.append("../bad", [nodeAdd("N1")])).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  it("reports damaged lines as warnings while keeping valid events", async () => {
    const events = await store();
    await events.append("composer", [nodeAdd("N1")]);

    const fs = await import("node:fs/promises");
    await fs.appendFile(path, "{not json\n", "utf8");

    const reloaded = await store();
    expect(reloaded.warnings.some((warning) => warning.code === "corrupt_line")).toBe(true);
    expect(reloaded.projectionOf("composer").nodes).toHaveLength(1);

    const appended = await reloaded.append("composer", [nodeAdd("N2")]);
    expect(appended.revision).toBe(2);
  });
});

describe("TaskEventStore revision notifications", () => {
  it("notifies each applied revision", async () => {
    const revisions: Array<[string, number]> = [];
    const events = await store({
      onRevision: (chain, revision) => revisions.push([chain, revision]),
    });

    await events.append("composer", [nodeAdd("N1")]);

    expect(revisions).toEqual([["composer", 1]]);
  });

  it("does not notify duplicate batches", async () => {
    const revisions: Array<[string, number]> = [];
    const events = await store({
      onRevision: (chain, revision) => revisions.push([chain, revision]),
    });

    const input = { ...nodeAdd("N1"), client_event_id: "once" };
    await events.append("composer", [input]);
    await events.append("composer", [input]);

    expect(revisions).toHaveLength(1);
  });
});
