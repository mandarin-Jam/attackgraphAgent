import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AttackgraphError, formatZodError } from "@attackgraph/shared";
import { z } from "zod";
import { writeJsonAtomic } from "./artifacts.js";

/**
 * RPT-7: captured flags. Flags are engagement deliverables, not secrets, so
 * they are persisted verbatim in `flags.json` and surfaced in the summary.
 */

export const FLAG_MAX_LENGTH = 512;

export const FlagCaptureSchema = z.strictObject({
  flag: z
    .string()
    .min(1)
    .max(FLAG_MAX_LENGTH)
    .refine(
      (value) =>
        !/\s/.test(value) &&
        [...value].every((char) => {
          const code = char.charCodeAt(0);
          return code >= 0x20 && code !== 0x7f;
        }),
      "flag 不能包含空白或控制字符",
    )
    .describe("从目标获取的完整 flag 原文"),
  source: z.string().min(1).max(1024).describe("flag 的来源，例如 URL、接口或文件"),
  evidence: z.string().max(4096).optional().describe("可核对的最小证据片段"),
  node_id: z.string().min(1).max(128).optional().describe("关联的攻击图节点 id"),
});
export type FlagCaptureInput = z.infer<typeof FlagCaptureSchema>;

export const FlagRecordSchema = z.strictObject({
  value: z.string().min(1).max(FLAG_MAX_LENGTH),
  source: z.string().min(1).max(1024),
  evidence: z.string().max(4096).optional(),
  node_id: z.string().min(1).max(128).optional(),
  captured_at: z.iso.datetime(),
});
export type FlagRecord = z.infer<typeof FlagRecordSchema>;

export const FlagListSchema = z
  .strictObject({
    task_id: z.string().min(1).max(128),
    generated_at: z.iso.datetime(),
    flags: z.array(FlagRecordSchema),
  })
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.flags.forEach((flag, index) => {
      if (seen.has(flag.value)) {
        ctx.addIssue({
          code: "custom",
          message: `flag 重复: ${flag.value}`,
          path: ["flags", index, "value"],
        });
      }
      seen.add(flag.value);
    });
  });
export type FlagList = z.infer<typeof FlagListSchema>;

export function parseFlagList(input: unknown): FlagList {
  const parsed = FlagListSchema.safeParse(input);
  if (!parsed.success) {
    throw new AttackgraphError(
      "VALIDATION_ERROR",
      `Flag 列表校验失败：${formatZodError(parsed.error)}`,
      {
        reason: formatZodError(parsed.error),
      },
    );
  }
  return parsed.data;
}

export interface FlagBookOptions {
  now?: () => Date;
}

export interface CaptureResult {
  flag: FlagRecord;
  duplicate: boolean;
}

/** Task-scoped in-memory flag registry; duplicate captures are idempotent. */
export class FlagBook {
  private readonly flags = new Map<string, FlagRecord>();
  private readonly now: () => Date;

  constructor(initial: readonly FlagRecord[] = [], options: FlagBookOptions = {}) {
    this.now = options.now ?? (() => new Date());
    for (const flag of initial) {
      if (this.flags.has(flag.value)) {
        throw new AttackgraphError("CONFLICT", `flag 重复: ${flag.value}`, { value: flag.value });
      }
      this.flags.set(flag.value, flag);
    }
  }

  capture(input: z.input<typeof FlagCaptureSchema>): CaptureResult {
    const parsed = FlagCaptureSchema.parse(input);
    const existing = this.flags.get(parsed.flag);
    if (existing !== undefined) return { flag: existing, duplicate: true };

    const flag: FlagRecord = {
      value: parsed.flag,
      source: parsed.source,
      ...(parsed.evidence === undefined ? {} : { evidence: parsed.evidence }),
      ...(parsed.node_id === undefined ? {} : { node_id: parsed.node_id }),
      captured_at: this.now().toISOString(),
    };
    this.flags.set(flag.value, flag);
    return { flag, duplicate: false };
  }

  has(value: string): boolean {
    return this.flags.has(value);
  }

  get(value: string): FlagRecord | undefined {
    return this.flags.get(value);
  }

  all(): FlagRecord[] {
    return [...this.flags.values()];
  }

  get size(): number {
    return this.flags.size;
  }
}

export async function writeFlags(
  runDir: string,
  flags: readonly FlagRecord[],
  meta: { taskId: string; generatedAt: string },
): Promise<string> {
  const payload: FlagList = {
    task_id: meta.taskId,
    generated_at: meta.generatedAt,
    flags: [...flags],
  };
  FlagListSchema.parse(payload);
  const path = join(runDir, "flags.json");
  await writeJsonAtomic(path, payload);
  return path;
}

/** Load `flags.json`; a missing file means no flags were captured yet. */
export async function loadFlagBook(
  runDir: string,
  options: FlagBookOptions = {},
): Promise<FlagBook> {
  let text: string;
  try {
    text = await readFile(join(runDir, "flags.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new FlagBook([], options);
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AttackgraphError("INTERNAL_ERROR", "flags.json 不是有效 JSON", { runDir });
  }
  return new FlagBook(parseFlagList(value).flags, options);
}
