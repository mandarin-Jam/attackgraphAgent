import { join, resolve } from "node:path";
import {
  defaultDataDir,
  defaultVulnDbPath,
  readTaskRecord,
  VulnIndex,
} from "@attackgraph/server";
import { bootstrap } from "./bootstrap.js";
import { DEFAULT_SERVER_URL } from "./client.js";
import {
  DEFAULT_GLOBAL_CONFIG_FILENAME,
  defaultConfigDir,
  resetGlobalApiKey,
} from "./config.js";
import {
  emptyInstallState,
  readInstallState,
  recordInstallPaths,
} from "./install-state.js";
import { syncToolCatalog } from "./tool-catalog-sync.js";
import { buildCleanupPlan, executeCleanup } from "./uninstall.js";
import { type Prompter, ReadlinePrompter } from "./prompt.js";
import { defaultServeIo, resolveRunsDir, runServe, type ServeIo } from "./serve.js";
import { runTaskCreate, type TaskCreateIo } from "./task-create.js";
import { runTestCommand } from "./test-command.js";

export const HELP = `AttackGraph CLI

用法:
  attackgraph [--port 8787] [--runs-dir ./runs] [--ui-dir <构建目录>] [--db <path>] [--no-open]
  attackgraph task create [--config ./attackgraph-task.yaml] [--server http://127.0.0.1:8787] [--yes]
  attackgraph test
  attackgraph index scan [--runs-dir ./runs] [--db <path>]
  attackgraph config reset-api-key
  attackgraph tools sync [--image <镜像>] [--file <路径>] [--force]
  attackgraph uninstall [--yes]

命令:
  (默认)               启动 AttackGraph 本地后端与内置前端（默认自动打开浏览器）
  task create          交互式确认初始任务配置并提交给本地后端（创建后立即启动）
  test                 启动内置 Web CTF 靶场并自动创建演示任务，结束后停止靶场
  index scan           把一个工作目录的任务快照导入全局漏洞索引
  config reset-api-key 清除全局配置中保存的模型 API Key（下次启动重新输入）
  tools sync           从沙箱镜像导出 tools.json 到全局配置
  uninstall            删除配置、数据库与任务快照等数据（保留 Docker 镜像）

数据位置:
  runs/<task-id>/                     当前工作目录下的任务快照
  <XDG_DATA_HOME>/attackgraph/*.db    跨工作目录的全局漏洞索引
  ~/.config/attackgraph/              配置目录（首次启动创建）
  ~/.config/attackgraph/skills/       技能包（仅从此处读取）
  ~/.config/attackgraph/tools.json    工具目录（可选，仅从此处读取）
  ~/.config/attackgraph/config.yaml   模型 API 配置 model.*、默认镜像 sandbox.image

配置优先级（高 → 低）: CLI 交互值 > 任务 YAML > 默认值
`;

export interface CliDependencies {
  cwd?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Whether stdin allows interactive prompts. */
  interactive?: boolean;
  waitForSignal?: ServeIo["waitForSignal"];
  openUrl?: ServeIo["openUrl"];
  /** Per-user config/skills directory; defaults to `~/.config/attackgraph`. */
  configDir?: string;
  /** Test seam for first-run questions. */
  prompter?: Prompter;
  /** Test seam for reading `tools.json` out of the toolset image. */
  readImageToolCatalog?: (image: string) => Promise<string>;
  /** Test seam for the first-run image pull. */
  imagePuller?: (image: string) => Promise<void>;
}

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

interface ParsedArgs {
  positionals: string[];
  values: Map<string, string>;
  flags: Set<string>;
}

function parseOptions(
  args: string[],
  valueFlags: readonly string[],
  booleanFlags: readonly string[] = [],
): ParsedArgs {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }

    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);

    if (booleanFlags.includes(name)) {
      if (inline !== undefined) throw new UsageError(`选项 --${name} 不接受值`);
      flags.add(name);
      continue;
    }

    if (!valueFlags.includes(name)) {
      throw new UsageError(`未知选项 --${name}`);
    }

    if (equals !== -1) {
      values.set(name, inline ?? "");
      continue;
    }

    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`选项 --${name} 缺少值`);
    }
    values.set(name, value);
    index += 1;
  }

  return { positionals, values, flags };
}

/** CLI flag > environment; both are resolved against the working directory. */
function uiOption(value: string | undefined, cwd: string): { uiDir?: string } {
  const raw = value ?? process.env.ATTACKGRAPH_UI_DIR;
  return raw === undefined ? {} : { uiDir: resolve(cwd, raw) };
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 8787;
  if (!/^\d+$/.test(raw)) throw new UsageError(`端口必须是整数: ${raw}`);
  const port = Number(raw);
  if (port < 0 || port > 65535) throw new UsageError(`端口超出范围: ${raw}`);
  return port;
}

/** Default command: start the local backend (name kept for tests/embedding). */
async function runServeCommand(
  args: string[],
  deps: CliDependencies,
  out: (line: string) => void,
  err: (line: string) => void,
  cwd: string,
): Promise<number> {
  const parsed = parseOptions(args, ["port", "runs-dir", "db", "ui-dir"], ["no-open"]);
  if (parsed.positionals.length > 0) {
    throw new UsageError(`未知命令: ${parsed.positionals.join(" ")}`);
  }
  const interactive = deps.interactive ?? Boolean(process.stdin.isTTY);
  const prepared = await bootstrap({
    configDir: deps.configDir,
    interactive,
    ...(deps.prompter === undefined
      ? interactive
        ? { prompter: new ReadlinePrompter() }
        : {}
      : { prompter: deps.prompter }),
    ...(deps.imagePuller === undefined ? {} : { imagePuller: deps.imagePuller }),
    out,
    err,
  });
  const runsDir = resolveRunsDir(cwd, parsed.values.get("runs-dir"));
  const dbPath =
    parsed.values.get("db") === undefined
      ? defaultVulnDbPath()
      : resolve(cwd, parsed.values.get("db") as string);
  await recordInstallPaths({
    configDir: prepared.configDir,
    dataDir: defaultDataDir(),
    dbPath,
    runsRoot: runsDir,
  }).catch(() => undefined);
  const defaults = defaultServeIo();
  const io: ServeIo = {
    out,
    err,
    waitForSignal: deps.waitForSignal ?? defaults.waitForSignal,
    ...(deps.openUrl === undefined ? { openUrl: defaults.openUrl } : { openUrl: deps.openUrl }),
  };
  return runServe(
    {
      port: parsePort(parsed.values.get("port")),
      runsDir,
      vulnDbPath: dbPath,
      ...(prepared.toolsetImage === undefined ? {} : { toolsetImage: prepared.toolsetImage }),
      ...(prepared.model === undefined ? {} : { modelConfig: prepared.model }),
      ...uiOption(parsed.values.get("ui-dir"), cwd),
      skillsDir: prepared.skillsDir,
      open: !parsed.flags.has("no-open"),
      cwd,
    },
    io,
  );
}

export async function runCli(argv: string[], deps: CliDependencies = {}): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line: string) => process.stderr.write(`${line}\n`));

  if (argv.includes("--help") || argv.includes("-h")) {
    out(HELP.trimEnd());
    return 0;
  }

  const [command, ...rest] = argv;

  try {
    if (command === "index") {
      const [subcommand, ...indexArgs] = rest;
      if (subcommand !== "scan") {
        throw new UsageError("用法: attackgraph index scan [--runs-dir ./runs] [--db <path>]");
      }
      const parsed = parseOptions(indexArgs, ["runs-dir", "db"]);
      if (parsed.positionals.length > 0) {
        throw new UsageError(`index scan 不接受位置参数: ${parsed.positionals.join(" ")}`);
      }
      const runsDir = resolveRunsDir(cwd, parsed.values.get("runs-dir"));
      const dbPath =
        parsed.values.get("db") === undefined
          ? defaultVulnDbPath()
          : resolve(cwd, parsed.values.get("db") as string);
      await recordInstallPaths({
        configDir: deps.configDir ?? defaultConfigDir(),
        dataDir: defaultDataDir(),
        dbPath,
        runsRoot: runsDir,
      }).catch(() => undefined);
      const index = new VulnIndex({ dbPath });
      try {
        const count = await index.reindexRunsRoot(runsDir, (runDir) => readTaskRecord(runDir));
        out(`已索引 ${runsDir}：${count} 条漏洞（数据库 ${dbPath}）`);
        return 0;
      } finally {
        index.close();
      }
    }

    if (command === "tools") {
      const [subcommand, ...toolArgs] = rest;
      if (subcommand !== "sync") {
        throw new UsageError(
          "用法: attackgraph tools sync [--image <镜像>] [--file <路径>] [--force]",
        );
      }
      const parsed = parseOptions(toolArgs, ["image", "file"], ["force"]);
      if (parsed.positionals.length > 0) {
        throw new UsageError(`tools sync 不接受位置参数: ${parsed.positionals.join(" ")}`);
      }
      const result = await syncToolCatalog({
        ...(deps.configDir === undefined ? {} : { configDir: deps.configDir }),
        ...(parsed.values.get("image") === undefined
          ? {}
          : { image: parsed.values.get("image") as string }),
        ...(parsed.values.get("file") === undefined
          ? {}
          : { toolsFile: resolve(cwd, parsed.values.get("file") as string) }),
        force: parsed.flags.has("force"),
        ...(deps.readImageToolCatalog === undefined
          ? {}
          : { readImageCatalog: deps.readImageToolCatalog }),
      });
      out(
        `已写入工具目录: ${result.toolsFile}（${result.tools} 个工具，镜像 ${result.image}）`,
      );
      return 0;
    }

    if (command === "test") {
      if (rest.length > 0) {
        throw new UsageError("attackgraph test 不接受参数");
      }
      return await runTestCommand({
        cwd,
        out,
        err,
        ...(deps.configDir === undefined ? {} : { configDir: deps.configDir }),
      });
    }

    if (command === "uninstall") {
      const parsed = parseOptions(rest, [], ["yes"]);
      if (parsed.positionals.length > 0) {
        throw new UsageError(`uninstall 不接受位置参数: ${parsed.positionals.join(" ")}`);
      }
      let state = emptyInstallState();
      try {
        state = await readInstallState();
      } catch (error) {
        err(
          `警告: ${error instanceof Error ? error.message : String(error)}；将只清理默认路径。`,
        );
      }
      const plan = await buildCleanupPlan(state, {
        cwd,
        ...(deps.configDir === undefined ? {} : { configDir: deps.configDir }),
      });
      if (!parsed.flags.has("yes")) {
        out("将删除以下数据文件与目录（Docker 镜像不会删除）：");
        for (const directory of plan.directories) out(`  目录: ${directory}`);
        for (const file of plan.files) out(`  文件: ${file}`);
        for (const skipped of plan.skipped) out(`  跳过: ${skipped.path}（${skipped.reason}）`);
        out("确认后运行: attackgraph uninstall --yes");
        return 2;
      }

      const result = await executeCleanup(plan);
      for (const path of result.removed) out(`已删除: ${path}`);
      for (const skipped of plan.skipped) out(`跳过: ${skipped.path}（${skipped.reason}）`);
      for (const failure of result.failed) err(`删除失败: ${failure.path}（${failure.reason}）`);
      out("Docker 镜像 gammer0/attackgraph-toolset:latest 未删除。");
      out("数据清理完成。请运行 npm uninstall -g attackgraph 卸载包。");
      return result.failed.length === 0 ? 0 : 1;
    }

    if (command === "task") {
      const [subcommand, ...taskArgs] = rest;
      if (subcommand !== "create") {
        throw new UsageError("用法: attackgraph task create [选项]");
      }
      const parsed = parseOptions(taskArgs, ["config", "server"], ["yes"]);
      if (parsed.positionals.length > 0) {
        throw new UsageError(`task create 不接受位置参数: ${parsed.positionals.join(" ")}`);
      }

      const io: TaskCreateIo = { out, err };
      return await runTaskCreate(
        {
          cwd,
          ...(parsed.values.get("config") === undefined
            ? {}
            : { configPath: parsed.values.get("config") as string }),
          serverUrl:
            parsed.values.get("server") ?? process.env.ATTACKGRAPH_SERVER_URL ?? DEFAULT_SERVER_URL,
          interactive: parsed.flags.has("yes")
            ? false
            : (deps.interactive ?? Boolean(process.stdin.isTTY)),
          assumeYes: parsed.flags.has("yes"),
        },
        io,
      );
    }

    if (command === "config") {
      const [subcommand, ...configArgs] = rest;
      if (subcommand !== "reset-api-key") {
        throw new UsageError("用法: attackgraph config reset-api-key");
      }
      if (configArgs.length > 0) {
        throw new UsageError(`config reset-api-key 不接受位置参数: ${configArgs.join(" ")}`);
      }
      const configDir = deps.configDir ?? defaultConfigDir();
      const configPath = join(configDir, DEFAULT_GLOBAL_CONFIG_FILENAME);
      await recordInstallPaths({
        configDir,
        dataDir: defaultDataDir(),
      }).catch(() => undefined);
      const cleared = await resetGlobalApiKey(configPath);
      out(
        cleared
          ? `已清除模型 API Key: ${configPath}。下次启动 attackgraph 时会提示重新输入。`
          : `未配置模型 API Key，无需重置: ${configPath}`,
      );
      return 0;
    }

    if (command === "serve") {
      throw new UsageError("serve 子命令已移除，请直接运行 attackgraph");
    }

    return await runServeCommand(argv, deps, out, err, cwd);
  } catch (error) {
    if (error instanceof UsageError) {
      err(`参数错误: ${error.message}`);
      return 2;
    }
    err(`错误: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
