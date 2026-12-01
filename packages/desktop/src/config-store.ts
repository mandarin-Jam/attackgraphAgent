import type { ConfigStore } from "@attackgraph/server";
import { applyConfigUpdate as applyUpdate, toConfigView } from "@attackgraph/server";
import type { GlobalConfig, GlobalConfigUpdate, GlobalConfigView } from "@attackgraph/shared";
import { defaultGlobalConfigPath, loadGlobalConfig, writeGlobalConfig } from "./global-config.js";

/**
 * 桌面端的配置存储：直接读写 `~/.config/attackgraph/config.yaml`。
 *
 * 权限保持 0600，密钥只在主进程内存在，不会回传到渲染进程。
 */
export class FileConfigStore implements ConfigStore {
  private readonly path: string;

  constructor(configPath?: string) {
    this.path = configPath ?? defaultGlobalConfigPath();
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
