import type { GlobalConfig, GlobalConfigUpdate, GlobalConfigView } from "@attackgraph/shared";

/**
 * 配置存储：由桌面壳实现（直接读写 config.yaml），server 只依赖这个接口。
 *
 * 拆成接口的原因是 server 包不该知道 `~/.config/attackgraph` 在哪，
 * 也不该引入 yaml 依赖——这些都属于桌面/CLI 的职责。
 */
export interface ConfigStore {
  /** 读取配置并以脱敏形式返回。 */
  read(): Promise<GlobalConfigView>;
  /** 合并写入；密钥留空表示保留原值。 */
  update(patch: GlobalConfigUpdate): Promise<GlobalConfigView>;
  /** 提供给模型发现用的明文设置；仅进程内使用。 */
  providerSettings(): Promise<GlobalConfig | undefined>;
}

/** 把配置转成可安全返回给界面的视图。 */
export function toConfigView(config: GlobalConfig, path: string): GlobalConfigView {
  const provider = config.model?.provider;
  const model =
    provider === undefined
      ? undefined
      : {
          provider,
          ...(config.model?.base_url === undefined ? {} : { base_url: config.model.base_url }),
          has_api_key: config.model?.api_key !== undefined,
        };
  const image = config.sandbox?.image;
  const servers = config.mcp?.servers;
  return {
    path,
    ...(image === undefined ? {} : { sandbox: { image } }),
    ...(model === undefined ? {} : { model }),
    ...(servers === undefined || servers.length === 0 ? {} : { mcp: { servers } }),
  };
}

/**
 * 应用一次更新，返回新的配置。
 *
 * 密钥语义：`clear_api_key` 优先于 `api_key`；两者都没有时沿用旧值。
 */
export function applyConfigUpdate(current: GlobalConfig, patch: GlobalConfigUpdate): GlobalConfig {
  const next: GlobalConfig = { ...current };

  if (patch.sandbox !== undefined) {
    const image = patch.sandbox.image?.trim();
    if (image === undefined || image === "") {
      delete next.sandbox;
    } else {
      next.sandbox = { ...current.sandbox, image };
    }
  }

  if (patch.model !== undefined) {
    const model = { ...current.model };
    const { provider, api_key: apiKey, base_url: baseUrl, clear_api_key: clear } = patch.model;

    if (provider !== undefined) model.provider = provider;

    if (baseUrl !== undefined) {
      const trimmed = baseUrl.trim();
      if (trimmed === "") delete model.base_url;
      else model.base_url = trimmed;
    }

    if (clear === true) {
      delete model.api_key;
    } else if (apiKey !== undefined && apiKey.trim() !== "") {
      model.api_key = apiKey.trim();
    }

    if (
      model.provider === undefined &&
      model.api_key === undefined &&
      model.base_url === undefined
    ) {
      delete next.model;
    } else if (model.provider !== undefined) {
      next.model = model as GlobalConfig["model"];
    }
  }

  if (patch.mcp !== undefined) {
    // The patch carries the full server list; `[]` clears the block.
    if (patch.mcp.servers.length === 0) {
      delete next.mcp;
    } else {
      next.mcp = { servers: patch.mcp.servers };
    }
  }

  return next;
}
