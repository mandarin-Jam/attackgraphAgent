import { AttackgraphError } from "@attackgraph/shared";

const MEMORY_UNITS: Readonly<Record<string, number>> = {
  "": 1,
  b: 1,
  k: 1024,
  kb: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
};

const MEMORY_PATTERN = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/i;
const CPU_PATTERN = /^\d+(?:\.\d+)?$/;

/** Parse Docker-style memory sizes (`512m`, `4g`, `1GiB` is rejected). */
export function parseMemory(value: string): number {
  const match = MEMORY_PATTERN.exec(value.trim());
  if (match === null) {
    throw new AttackgraphError("VALIDATION_ERROR", `无法解析内存限制: ${value}`, { value });
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? "").toLowerCase();
  const multiplier = MEMORY_UNITS[unit];
  if (multiplier === undefined || !Number.isFinite(amount) || amount <= 0) {
    throw new AttackgraphError("VALIDATION_ERROR", `无法解析内存限制: ${value}`, { value });
  }
  const bytes = Math.round(amount * multiplier);
  if (bytes < 1024 * 1024) {
    throw new AttackgraphError("VALIDATION_ERROR", "内存限制不得低于 1 MiB", { value });
  }
  return bytes;
}

/** Parse CPU shares into Docker `NanoCpus` (1 CPU = 1e9). */
export function parseCpu(value: string): number {
  const trimmed = value.trim();
  if (!CPU_PATTERN.test(trimmed)) {
    throw new AttackgraphError("VALIDATION_ERROR", `无法解析 CPU 限制: ${value}`, { value });
  }
  const cpus = Number(trimmed);
  if (!Number.isFinite(cpus) || cpus <= 0) {
    throw new AttackgraphError("VALIDATION_ERROR", `无法解析 CPU 限制: ${value}`, { value });
  }
  return Math.round(cpus * 1_000_000_000);
}

export interface ResolvedResources {
  memoryBytes: number;
  nanoCpus: number;
}

export interface ResourceSpec {
  cpu?: string;
  memory?: string;
}

export const DEFAULT_RESOURCES: Required<ResourceSpec> = {
  cpu: "1",
  memory: "1g",
};

/** Resolve a partial resource spec using defaults, validating both values. */
export function resolveResources(spec: ResourceSpec | undefined): ResolvedResources {
  const cpu = spec?.cpu ?? DEFAULT_RESOURCES.cpu;
  const memory = spec?.memory ?? DEFAULT_RESOURCES.memory;
  return { memoryBytes: parseMemory(memory), nanoCpus: parseCpu(cpu) };
}
