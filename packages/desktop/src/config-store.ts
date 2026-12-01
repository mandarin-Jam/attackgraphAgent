import { homedir } from "node:os";
import { join } from "node:path";
import { loadGlobalConfig, writeGlobalConfig } from "@attackgraph/cli";
import type { ConfigStore } from "@attackgraph/server";
import { applyConfigUpdate as applyUpdate, toConfigView } from "@attackgraph/server";
import type { GlobalConfig, GlobalConfigUpdate, GlobalConfigView } from "@attackgraph/shared";

/**
 * 桌面端的配置存储：直接读写 `~/.config/attackgraph/config.yaml`。
 *
 * 复用 CLI 的 load/write，保证与命令行看到的配置完全一致（含 0600 权限）。
 */
export class FileConfigStore implements ConfigStore {
  private readonly path: string;

  constructor(configPath?: string) {
    this.path = configPath ?? join(homedir(), ".config", "attackgraph", "config.yaml");
  }

  async read(): Promise<GlobalConfigView> {
    return toConfigView(await this.load(), this.path);
  }

  async update(patch: GlobalConfigUpdate): Promise<GlobalConfigView> {
    const current = await this.load();
    const next = applyUpdate(current, patch);
    await writeGlobalConfig(this.path, next);
    return toConfigView(next, this.path);
  }

  /** 供模型发现使用；密钥只留在主进程内。 */
  async providerSettings(): Promise<GlobalConfig | undefined> {
    return this.load();
  }

  private async load(): Promise<GlobalConfig> {
    return loadGlobalConfig(this.path);
  }
}
