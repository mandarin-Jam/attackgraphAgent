import type { FlagToolPort, FlagToolResult, GraphToolStore } from "@attackgraph/agent";
import { type NewEventInput, nextMilestoneNodeId } from "@attackgraph/core";
import { type FlagBook, type FlagCaptureInput, writeFlags } from "@attackgraph/reports";

/**
 * AGT-11 runtime adapter. A flag capture atomically updates the in-memory
 * registry, appends a milestone (plus an optional evidence edge), and persists
 * `flags.json`. Duplicate captures are idempotent and create no new node.
 */

export interface TaskFlagServiceOptions {
  store: GraphToolStore;
  book: FlagBook;
  runDir: string;
  taskId: string;
  now?: () => Date;
}

export class TaskFlagService implements FlagToolPort {
  private readonly now: () => Date;

  constructor(private readonly options: TaskFlagServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async capture(input: FlagCaptureInput): Promise<FlagToolResult> {
    const existing = this.options.book.get(input.flag);
    if (existing !== undefined) {
      return { captured: false, duplicate: true, flag: existing };
    }

    const projection = this.options.store.projection();
    const used = new Set(projection.nodes.map((node) => node.id));
    const nodeId = nextMilestoneNodeId(used, "flag");
    const events: NewEventInput[] = [
      {
        op: "milestone.add",
        data: {
          title: `FLAG: ${input.flag}`,
          status: "success",
          significance: { kind: "flag", value: input.flag, rule_id: "capture_flag" },
          evidence: input.evidence ?? input.source,
        },
      },
    ];
    if (input.node_id !== undefined && used.has(input.node_id)) {
      events.push({
        op: "edge.add",
        data: { from: input.node_id, to: nodeId, kind: "success" },
      });
    }

    await this.options.store.append(events);

    const captured = this.options.book.capture({ ...input, node_id: nodeId });
    await writeFlags(this.options.runDir, this.options.book.all(), {
      taskId: this.options.taskId,
      generatedAt: this.now().toISOString(),
    });

    return {
      captured: true,
      duplicate: captured.duplicate,
      flag: captured.flag,
      node_id: nodeId,
    };
  }
}
