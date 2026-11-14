import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GlobalConfigStore } from "@attackgraph/server";
import { type GlobalConfig, GlobalConfigSchema, type Profiles } from "@attackgraph/shared";
import { stringify as stringifyYaml } from "yaml";
import { loadGlobalConfig } from "./config.js";

/**
 * File-backed global config used by the local profile editor.
 *
 * Writes are atomic (temp file + rename) and mode 0600; profiles carry no
 * secrets, but the config directory also holds operator settings.
 */
export class FileGlobalConfigStore implements GlobalConfigStore {
  constructor(readonly path: string) {}

  read(): Promise<GlobalConfig> {
    return loadGlobalConfig(this.path);
  }

  async writeProfiles(profiles: Profiles): Promise<GlobalConfig> {
    const current = await loadGlobalConfig(this.path);
    const next = GlobalConfigSchema.parse({ ...current, profiles });
    const directory = dirname(this.path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temp = join(directory, `.${Date.now()}-${process.pid}.config.yaml.tmp`);
    await writeFile(temp, stringifyYaml(next), { encoding: "utf8", mode: 0o600 });
    await rename(temp, this.path);
    return next;
  }
}
