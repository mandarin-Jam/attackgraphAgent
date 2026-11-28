import { execFile } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseToolCatalog } from "@attackgraph/sandbox";
import { DEFAULT_TOOLSET_IMAGE } from "./bootstrap.js";
import {
  DEFAULT_GLOBAL_CONFIG_FILENAME,
  DEFAULT_TOOLS_FILENAME,
  defaultConfigDir,
  loadGlobalConfig,
} from "./config.js";

/** Catalog location inside the toolset image. Runtime never reads this path. */
export const TOOL_CATALOG_CONTAINER_PATH = "/opt/attackgraph/tools.json";

export interface SyncToolCatalogOptions {
  configDir?: string;
  image?: string;
  toolsFile?: string;
  force?: boolean;
  /** Test seam; defaults to `docker run --rm --network none --entrypoint cat`. */
  readImageCatalog?: (image: string) => Promise<string>;
}

export interface SyncToolCatalogResult {
  image: string;
  toolsFile: string;
  tools: number;
}

export async function readImageToolCatalog(image: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    execFile(
      "docker",
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--entrypoint",
        "cat",
        image,
        TOOL_CATALOG_CONTAINER_PATH,
      ],
      { maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        const detail = stderr.trim().length > 0 ? stderr.trim() : error.message;
        reject(new Error(`无法从镜像读取工具目录 ${image}: ${detail}`));
      },
    );
  });
}

/**
 * Export the catalog shipped inside the toolset image to the per-user config
 * directory. Runtime reads remain host-only; this command is the explicit
 * import step.
 */
export async function syncToolCatalog(
  options: SyncToolCatalogOptions = {},
): Promise<SyncToolCatalogResult> {
  const configDir = options.configDir ?? defaultConfigDir();
  const globalConfigFile = join(configDir, DEFAULT_GLOBAL_CONFIG_FILENAME);
  const config = await loadGlobalConfig(globalConfigFile);
  const image = options.image ?? config.sandbox?.image ?? DEFAULT_TOOLSET_IMAGE;
  const toolsFile = options.toolsFile ?? join(configDir, DEFAULT_TOOLS_FILENAME);

  if (options.force !== true) {
    try {
      await access(toolsFile);
      throw new Error(`工具目录已存在: ${toolsFile}。使用 --force 覆盖。`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  const read = options.readImageCatalog ?? readImageToolCatalog;
  const text = await read(image);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`镜像 ${image} 的 ${TOOL_CATALOG_CONTAINER_PATH} 不是有效 JSON`);
  }
  const catalog = parseToolCatalog(parsed);
  await mkdir(dirname(toolsFile), { recursive: true, mode: 0o700 });
  await writeFile(toolsFile, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  return { image, toolsFile, tools: catalog.tools.length };
}
