import { CHAIN_NAME_PATTERN } from "@attackgraph/shared";

/**
 * Root owns exactly two canvases per task, and they are built at different
 * moments:
 *
 * - `plan` is written once when the task starts: the full breakdown, before
 *   any sub-agent runs. Root does not amend its structure afterwards.
 * - `feedback` is written once when every sub-agent has finished: the merged
 *   result, with references back into each sub-agent canvas.
 *
 * Keeping them separate is what makes "what we planned" comparable to "what we
 * got" — the two never interleave, and each layout runs once.
 */

export type RootCanvas = "plan" | "feedback";

export const ROOT_CANVAS_SUFFIX: Readonly<Record<RootCanvas, string>> = Object.freeze({
  plan: "root.plan",
  feedback: "root.feedback",
});

export const ROOT_CANVAS_TITLE: Readonly<Record<RootCanvas, string>> = Object.freeze({
  plan: "编排图",
  feedback: "反馈图",
});

/** `<task>.root.plan` / `<task>.root.feedback`, clamped to the chain name limit. */
export function rootChainName(taskId: string, canvas: RootCanvas): string {
  const suffix = ROOT_CANVAS_SUFFIX[canvas];
  const room = 64 - suffix.length - 1;
  const base = taskId.slice(0, Math.max(1, room));
  return `${base}.${suffix}`;
}

/** `sub-1` -> `<task>.sub-1`, used for sub-agent canvases. */
export function subAgentChainName(taskId: string, slug: string): string {
  const prefix = `${taskId}.`;
  const room = 64 - prefix.length;
  const safe = slug.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, Math.max(1, room));
  return CHAIN_NAME_PATTERN.test(`${prefix}${safe}`) ? `${prefix}${safe}` : `${taskId}.sub`;
}

export interface RootCanvasPlan {
  canvas: RootCanvas;
  chain: string;
  title: string;
  /** Build this canvas now? Feedback waits for every sub-agent. */
  ready: boolean;
  /** Human-readable reason, surfaced in the status panel. */
  blockedReason?: string;
}

export interface RootCanvasSchedule {
  plan: RootCanvasPlan;
  feedback: RootCanvasPlan;
}

/**
 * Decide which root canvases may be written. `plan` opens at task start;
 * `feedback` opens only once all sub-agents have reported.
 *
 * `subAgentStates` maps sub-agent id -> finished. An empty map means no
 * sub-agent was created yet, which also blocks feedback (nothing to merge).
 */
export function scheduleRootCanvases(
  taskId: string,
  options: { started: boolean; subAgentStates: ReadonlyMap<string, boolean> },
): RootCanvasSchedule {
  const planChain = rootChainName(taskId, "plan");
  const feedbackChain = rootChainName(taskId, "feedback");

  const total = options.subAgentStates.size;
  const finished = [...options.subAgentStates.values()].filter(Boolean).length;

  const feedbackReady = options.started && total > 0 && finished === total;
  let blockedReason: string | undefined;
  if (!options.started) {
    blockedReason = "任务尚未开始";
  } else if (total === 0) {
    blockedReason = "还没有派发子 agent";
  } else if (finished < total) {
    blockedReason = `等待子 agent 完成（${finished}/${total}）`;
  }

  return {
    plan: {
      canvas: "plan",
      chain: planChain,
      title: ROOT_CANVAS_TITLE.plan,
      ready: options.started,
      ...(options.started ? {} : { blockedReason: "任务尚未开始" }),
    },
    feedback: {
      canvas: "feedback",
      chain: feedbackChain,
      title: ROOT_CANVAS_TITLE.feedback,
      ready: feedbackReady,
      ...(blockedReason === undefined ? {} : { blockedReason }),
    },
  };
}

/** Reject writes that arrive outside the canvas's window. */
export function assertCanvasWritable(schedule: RootCanvasSchedule, canvas: RootCanvas): void {
  const entry = schedule[canvas];
  if (entry.ready) return;
  throw new Error(`${canvas} 画布尚不可写：${entry.blockedReason ?? "时机未到"}`);
}
