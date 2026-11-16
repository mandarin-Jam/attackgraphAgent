import { AttackgraphError } from "@attackgraph/shared";

/**
 * Host-side contract for the container tool catalog. The catalog is display
 * only: it tells the model which CLIs the image ships and how to invoke them.
 * Tools run through `run_command`; nothing here is executed by the host.
 *
 * The catalog is still untrusted input (image layer or operator override), so
 * every field is validated before it is rendered into a prompt.
 */

export const TOOL_CATALOG_CONTAINER_PATH = "/opt/attackgraph/tools.json";
export const TOOL_CATALOG_VERSION = 1;
export const MAX_CATALOG_TOOLS = 128;
export const TOOL_CATALOG_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/;

export interface ToolCatalogEntry {
  name: string;
  description: string;
  /** One-line example invocation shown to the model. */
  usage?: string;
}

export interface ToolCatalog {
  version: number;
  tools: ToolCatalogEntry[];
}

export const EMPTY_TOOL_CATALOG: ToolCatalog = { version: TOOL_CATALOG_VERSION, tools: [] };

function invalid(message: string, detail?: Record<string, unknown>): never {
  throw new AttackgraphError("VALIDATION_ERROR", `工具目录无效：${message}`, detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function singleLine(value: string): boolean {
  return !value.includes("\n") && !value.includes("\r");
}

function parseEntry(value: unknown, index: number): ToolCatalogEntry {
  if (!isRecord(value)) invalid(`tools[${index}] 必须是对象`);
  const name = value.name;
  if (typeof name !== "string" || !TOOL_CATALOG_NAME_PATTERN.test(name)) {
    invalid(`tools[${index}].name 非法`);
  }
  if (
    typeof value.description !== "string" ||
    value.description.trim().length === 0 ||
    value.description.length > 1000 ||
    !singleLine(value.description)
  ) {
    invalid(`工具 ${name} 的 description 必须是单行、1..1000 字符`);
  }
  if (value.usage !== undefined) {
    if (
      typeof value.usage !== "string" ||
      value.usage.length === 0 ||
      value.usage.length > 2000 ||
      !singleLine(value.usage)
    ) {
      invalid(`工具 ${name} 的 usage 必须是单行、1..2000 字符`);
    }
  }
  return {
    name,
    description: value.description,
    ...(value.usage === undefined ? {} : { usage: value.usage }),
  };
}

export function parseToolCatalog(value: unknown): ToolCatalog {
  if (!isRecord(value)) invalid("目录必须是对象");
  if (value.version !== TOOL_CATALOG_VERSION) {
    invalid(`不支持的 version: ${String(value.version)}`);
  }
  if (!Array.isArray(value.tools)) invalid("tools 必须是数组");
  if (value.tools.length > MAX_CATALOG_TOOLS) {
    invalid(`工具数量超过上限 ${MAX_CATALOG_TOOLS}`);
  }
  const names = new Set<string>();
  const tools = value.tools.map((entry, index) => {
    const parsed = parseEntry(entry, index);
    if (names.has(parsed.name)) invalid(`工具名重复: ${parsed.name}`);
    names.add(parsed.name);
    return parsed;
  });
  return { version: TOOL_CATALOG_VERSION, tools };
}
