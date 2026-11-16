import { resolve } from "node:path";
import { defaultVulnDbPath, readTaskRecord, VulnIndex } from "@attackgraph/server";
import { bootstrap } from "./bootstrap.js";
import { DEFAULT_SERVER_URL } from "./client.js";
import { defaultGlobalConfigPath } from "./config.js";
import { type Prompter, ReadlinePrompter } from "./prompt.js";
import { defaultServeIo, resolveRunsDir, runServe, type ServeIo } from "./serve.js";
import { runTaskCreate, type TaskCreateIo } from "./task-create.js";

export const HELP = `AttackGraph CLI

用法:
  attackgraph serve [--port 8787] [--config ~/.config/attackgraph/config.yaml] [--runs-dir ./runs] [--tools-file ./.attackgraph/tools.json] [--ui-dir <构建目录>] [--skills-dir <目录>] [--db <path>] [--no-open]
  attackgraph task create [--config ./attackgraph-task.yaml] [--server http://127.0.0.1:8787] [--yes]
  attackgraph index scan [--runs-dir ./runs] [--db <path>]

命令:
  serve          启动 AttackGraph 本地后端与内置前端（默认自动打开浏览器）
  task create    交互式确认初始任务配置并提交给本地后端（创建后立即启动）
  index scan     把一个工作目录的任务快照导入全局漏洞索引

数据位置:
  runs/<task-id>/                     当前工作目录下的任务快照
  <XDG_DATA_HOME>/attackgraph/*.db    跨工作目录的全局漏洞索引
  ~/.config/attackgraph/              全局配置、API 密钥、技能包（首次启动创建）
  ~/.config/attackgraph/skills/       可编辑的技能包

配置优先级（高 → 低）: CLI 交互值 > 任务 YAML > profile > 默认值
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
  /** Test seam for the bundled skill source tree. */
  bundledSkillsDir?: string;
  /** Test seam for first-run questions. */
  prompter?: Prompter;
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

function skillsOption(value: string | undefined, cwd: string): { skillsDir?: string } {
  const raw = value ?? process.env.ATTACKGRAPH_SKILLS_DIR;
  return raw === undefined ? {} : { skillsDir: resolve(cwd, raw) };
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 8787;
  if (!/^\d+$/.test(raw)) throw new UsageError(`端口必须是整数: ${raw}`);
  const port = Number(raw);
  if (port < 0 || port > 65535) throw new UsageError(`端口超出范围: ${raw}`);
  return port;
}

export async function runCli(argv: string[], deps: CliDependencies = {}): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line: string) => process.stderr.write(`${line}\n`));

  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    const help = argv.length === 0 ? err : out;
    help(HELP.trimEnd());
    return argv.length === 0 ? 2 : 0;
  }

  const [command, ...rest] = argv;

  try {
    if (command === "serve") {
      const parsed = parseOptions(
        rest,
        ["port", "config", "runs-dir", "tools-file", "db", "ui-dir", "skills-dir"],
        ["no-open"],
      );
      if (parsed.positionals.length > 0) {
        throw new UsageError(`serve 不接受位置参数: ${parsed.positionals.join(" ")}`);
      }
      const interactive = deps.interactive ?? Boolean(process.stdin.isTTY);
      const prepared = await bootstrap({
        configDir: deps.configDir,
        bundledSkillsDir: deps.bundledSkillsDir,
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
      const skills = skillsOption(parsed.values.get("skills-dir"), cwd);
      const defaults = defaultServeIo();
      const io: ServeIo = {
        out,
        err,
        waitForSignal: deps.waitForSignal ?? defaults.waitForSignal,
        ...(deps.openUrl === undefined ? { openUrl: defaults.openUrl } : { openUrl: deps.openUrl }),
      };
      return await runServe(
        {
          port: parsePort(parsed.values.get("port")),
          runsDir: resolveRunsDir(cwd, parsed.values.get("runs-dir")),
          globalConfigPath:
            parsed.values.get("config") === undefined
              ? defaultGlobalConfigPath()
              : resolve(cwd, parsed.values.get("config") as string),
          ...(parsed.values.get("db") === undefined
            ? {}
            : { vulnDbPath: resolve(cwd, parsed.values.get("db") as string) }),
          ...(parsed.values.get("tools-file") === undefined
            ? {}
            : { toolsFile: resolve(cwd, parsed.values.get("tools-file") as string) }),
          ...uiOption(parsed.values.get("ui-dir"), cwd),
          ...(skills.skillsDir === undefined ? { skillsDir: prepared.skillsDir } : skills),
          open: !parsed.flags.has("no-open"),
          cwd,
        },
        io,
      );
    }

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
      const index = new VulnIndex({ dbPath });
      try {
        const count = await index.reindexRunsRoot(runsDir, (runDir) => readTaskRecord(runDir));
        out(`已索引 ${runsDir}：${count} 条漏洞（数据库 ${dbPath}）`);
        return 0;
      } finally {
        index.close();
      }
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

    err(`未知命令: ${command}`);
    err(HELP.trimEnd());
    return 2;
  } catch (error) {
    if (error instanceof UsageError) {
      err(`参数错误: ${error.message}`);
      return 2;
    }
    err(`错误: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
