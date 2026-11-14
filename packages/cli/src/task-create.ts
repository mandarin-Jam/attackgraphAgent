import { stringify } from "yaml";
import { ApiClient, ApiError, DEFAULT_SERVER_URL, describeTransportError } from "./client.js";
import {
  DEFAULT_BUDGET,
  DEFAULT_CONCURRENCY,
  defaultGlobalConfigPath,
  finalizeTaskConfig,
  loadGlobalConfig,
  loadTaskConfigFile,
  mergeTaskSpec,
  resolveConfigPath,
  resolveProfile,
  type TaskOverrides,
} from "./config.js";
import { type Prompter, promptTaskOverrides, ReadlinePrompter } from "./prompt.js";

export interface TaskCreateIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export function defaultTaskCreateIo(): TaskCreateIo {
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  };
}

export interface TaskCreateOptions {
  cwd: string;
  /** `--config`; when omitted the default working-directory file is optional. */
  configPath?: string;
  globalConfigPath?: string;
  serverUrl?: string;
  /** Interactive only when stdin is a TTY and `--yes` was not passed. */
  interactive?: boolean;
  /** Skip the final confirmation. */
  assumeYes?: boolean;
  /** Test seams. */
  prompter?: Prompter;
  client?: ApiClient;
}

/**
 * CLI-2/CLI-3: resolve the effective task config (CLI > YAML > profile >
 * defaults), show it, and submit it to the local control plane.
 */
export async function runTaskCreate(
  options: TaskCreateOptions,
  io: TaskCreateIo = defaultTaskCreateIo(),
): Promise<number> {
  const configPath = resolveConfigPath(options.cwd, options.configPath);
  const globalConfigPath = options.globalConfigPath ?? defaultGlobalConfigPath();
  const serverUrl = options.serverUrl ?? process.env.ATTACKGRAPH_SERVER_URL ?? DEFAULT_SERVER_URL;

  let prompter: Prompter | undefined;
  let ownsPrompter = false;
  try {
    const global = await loadGlobalConfig(globalConfigPath);
    const file = await loadTaskConfigFile(configPath, {
      required: options.configPath !== undefined,
    });
    const profile = resolveProfile(global, file?.profile);

    const base = mergeTaskSpec({ file: file ?? undefined, profile });
    let overrides: TaskOverrides | undefined;
    if (options.interactive === true) {
      prompter = options.prompter ?? new ReadlinePrompter();
      ownsPrompter = options.prompter === undefined;
      overrides = await promptTaskOverrides(prompter, {
        ...base,
        budget: base.budget ?? DEFAULT_BUDGET,
        concurrency: base.concurrency ?? DEFAULT_CONCURRENCY,
      });
    }

    const config = finalizeTaskConfig(
      mergeTaskSpec({ file: file ?? undefined, profile, overrides }),
      file?.profile,
    );

    io.out("即将创建任务：");
    io.out(stringify(config).trimEnd());

    if (options.assumeYes !== true) {
      const confirmed =
        prompter === undefined ? true : await prompter.confirm("确认创建任务？", true);
      if (!confirmed) {
        io.out("已取消任务创建。");
        return 0;
      }
    }

    const client = options.client ?? new ApiClient(serverUrl);
    try {
      await client.health();
      const record = await client.createTask(config);
      io.out(`任务已创建: ${record.id}`);
      io.out(`运行目录: ${record.runDir}`);
      io.out(`状态: ${record.status}`);
      return 0;
    } catch (error) {
      if (error instanceof ApiError) {
        io.err(`服务返回错误 [${error.code}]: ${error.message}`);
      } else {
        io.err(`创建任务失败: ${describeTransportError(error, serverUrl)}`);
      }
      return 1;
    }
  } catch (error) {
    io.err(`配置错误: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    if (ownsPrompter && prompter instanceof ReadlinePrompter) prompter.close();
  }
}
