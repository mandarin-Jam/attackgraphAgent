import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphToolStore } from "@attackgraph/agent";
import { type NewEventInput, nextMilestoneNodeId } from "@attackgraph/core";
import { FlagBook } from "@attackgraph/reports";
import type {
  EdgeAdd,
  GraphEdge,
  GraphNode,
  GraphProjection,
  MilestoneAddData,
} from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskFlagService } from "./flag-service.js";

/** AGT-11: capture_flag persists a flag, milestone, and optional evidence edge. */

let root: string;

class FakeStore implements GraphToolStore {
  readonly chain = "root";
  readonly agent = "attackgraph";
  readonly batches: NewEventInput[][] = [];
  private nodes: GraphNode[] = [];
  private edges: GraphEdge[] = [];

  constructor(seed: string[] = []) {
    for (const id of seed) {
      this.nodes.push({
        id,
        type: "action",
        status: "success",
        title: id,
        lines: [],
        refs: [],
        significance: null,
        archived: false,
      });
    }
  }

  projection(): GraphProjection {
    return {
      chain: this.chain,
      title: "root",
      agent: this.agent,
      nodes: [...this.nodes],
      edges: [...this.edges],
      revision: this.batches.length,
    };
  }

  async append(inputs: readonly NewEventInput[]): Promise<{ revision: number }> {
    this.batches.push([...inputs]);
    for (const event of inputs) {
      if (event.op === "milestone.add") {
        const data = event.data as MilestoneAddData;
        const id = nextMilestoneNodeId(new Set(this.nodes.map((node) => node.id)), "flag");
        this.nodes.push({
          id,
          type: "milestone",
          status: data.status,
          title: data.title,
          lines: data.evidence === undefined ? [] : [data.evidence],
          refs: [],
          significance: {
            kind: data.significance.kind,
            value: data.significance.value,
            ...(data.significance.rule_id === undefined
              ? {}
              : { rule_id: data.significance.rule_id }),
          },
          archived: false,
        });
      }
      if (event.op === "edge.add") {
        const data = event.data as EdgeAdd;
        this.edges.push({
          from: data.from,
          to: data.to,
          kind: data.kind,
          label: data.label,
          style: data.style,
        });
      }
    }
    return { revision: this.batches.length };
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "attackgraph-flag-service-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("TaskFlagService", () => {
  it("appends a flag milestone, links evidence, and writes flags.json", async () => {
    const store = new FakeStore(["N4"]);
    const book = new FlagBook([], { now: () => new Date("2026-11-14T00:00:00.000Z") });
    const service = new TaskFlagService({
      store,
      book,
      runDir: root,
      taskId: "task-1",
      now: () => new Date("2026-11-14T00:00:00.000Z"),
    });

    const result = await service.capture({
      flag: "POCTF{sqli}",
      source: "http://lab/login",
      evidence: "admin' OR 1=1 --",
      node_id: "N4",
    });

    expect(result).toMatchObject({ captured: true, duplicate: false, node_id: "FLAG" });
    expect(store.batches[0]).toEqual([
      {
        op: "milestone.add",
        data: {
          title: "FLAG: POCTF{sqli}",
          status: "success",
          significance: { kind: "flag", value: "POCTF{sqli}", rule_id: "capture_flag" },
          evidence: "admin' OR 1=1 --",
        },
      },
      { op: "edge.add", data: { from: "N4", to: "FLAG", kind: "success" } },
    ]);

    const flags = JSON.parse(await readFile(join(root, "flags.json"), "utf8")) as {
      flags: Array<{ value: string; node_id?: string }>;
    };
    expect(flags.flags).toEqual([
      expect.objectContaining({ value: "POCTF{sqli}", node_id: "FLAG" }),
    ]);
  });

  it("is idempotent for duplicate flags", async () => {
    const store = new FakeStore();
    const book = new FlagBook();
    const service = new TaskFlagService({ store, book, runDir: root, taskId: "task-1" });

    await service.capture({ flag: "POCTF{one}", source: "a" });
    const second = await service.capture({ flag: "POCTF{one}", source: "b" });

    expect(second).toMatchObject({ captured: false, duplicate: true });
    expect(store.batches).toHaveLength(1);
    expect(book.size).toBe(1);
  });

  it("uses FLAG2 for a second distinct flag and ignores unknown node ids", async () => {
    const store = new FakeStore();
    const service = new TaskFlagService({
      store,
      book: new FlagBook(),
      runDir: root,
      taskId: "task-1",
    });

    const first = await service.capture({ flag: "POCTF{one}", source: "a" });
    const second = await service.capture({ flag: "POCTF{two}", source: "b", node_id: "N404" });

    expect(first.node_id).toBe("FLAG");
    expect(second.node_id).toBe("FLAG2");
    expect(store.batches[1]).toHaveLength(1);
  });
});
