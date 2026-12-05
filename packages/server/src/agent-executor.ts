import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AGENT_MESSAGE_LOG,
  AgentControl,
  AgentMessageBus,
  AgentPresence,
  type AgentRunPort,
  buildTaskResumePrompt,
  buildTaskStartPrompt,
  createCommunicationTool,
  createCreateAgentTool,
  createMessageDeliveryFilter,
  createModelProvider,
  createProcessTools,
  createShellTools,
  createTaskAgent,
  EMPTY_SKILL_CATALOG,
  LoopSubAgentExecutor,
  MultiAgentCoordinator,
  type ProcessStartInput,
  type ProcessToolPort,
  parseModelRef,
  SdkAgentRunner,
  type ShellToolPort,
  SingleAgentLoop,
  type SkillCatalog,
  SkillRegistry,
} from "@attackgraph/agent";
import {
  buildTaskSummary,
  parseVulnerabilityList,
  ReportBook,
  TASK_RUN_DIRS,
  writeCoverageJson,
  writeSarif,
  writeTaskSummary,
  writeVulnerabilityArtifacts,
} from "@attackgraph/reports";
import {
  cleanupManagedNetworks,
  cleanupTaskNetworks,
  createDockerPort,
  createTaskNetwork,
  type DockerPort,
  EMPTY_TOOL_CATALOG,
  FileReader,
  FileWriter,
  type ProcessExecResult,
  type ProcessReadResult,
  type ProcessStopResult,
  type ProcessWriteResult,
  parseToolCatalog,
  SANDBOX_WORKSPACE_DIR,
  SandboxManager,
  ShellProcessManager,
  ShellRunner,
  type TaskNetwork,
  type ToolCatalog,
} from "@attackgraph/sandbox";
import {
  AttackgraphError,
  type ModelProviderSettings,
  type TaskRecord,
  type TaskSpec,
  toModelProviderSettings,
} from "@attackgraph/shared";
import type { Agent, ModelProvider } from "@openai/agents";
import type { ConfigStore } from "./config-store.js";
import {
  createEventGraphToolStore,
  type TaskExecutionControl,
  type TaskExecutionOutcome,
  type TaskExecutionRequest,
  type TaskExecutor,
} from "./task-executor.js";

/**
 * SVC-3 runtime adapter: starts AGT-5/AGT-6 loops for a task, persists the
 * four report artifacts at terminal states, and exposes cooperative pause and
 * cancel. Model access stays behind `runnerFactory`, so tests need no network.
 */

export interface AgentTaskExecutorOptions {
  /** Optional model provider override; otherwise built from `task.model`. */
  modelProvider?: ModelProvider;
  /** `model` block from `~/.config/attackgraph/config.yaml`. */
  modelConfig?: ModelProviderSettings;
  /**
   * Live config source. When set, model settings and the default sandbox image
   * are resolved on every task start so edits made in the UI apply immediately.
   */
  configStore?: ConfigStore;
  /** Fake run port injection for tests. */
  runnerFactory?: (agent: Agent, request: TaskExecutionRequest) => AgentRunPort;
  /** Docker port override; defaults to the real daemon on first command. */
  docker?: DockerPort;
  language?: string;
  now?: () => Date;
  /**
   * Toolset image used when a task omits `sandbox.image`. Setting this makes
   * all action tools run in the container instead of the host process.
   */
  toolsetImage?: string;
  /** Host-side tool catalog, normally `~/.config/attackgraph/tools.json`. */
  toolsFile?: string;
  /** Pre-built skill catalog; takes precedence over `skillsDir`. */
  skills?: SkillCatalog;
  /** User skill directory, normally `~/.config/attackgraph/skills`. */
  skillsDir?: string;
}

function taskPromptOptions(
  task: TaskRecord,
  shell: TaskShellSession | undefined,
  description: string | undefined,
) {
  return {
    taskName: task.name,
    targets: task.targets,
    ...(description === undefined ? {} : { description }),
    capabilities: {
      shell: shell !== undefined,
      files: shell !== undefined,
      processes: shell !== undefined,
    },
  };
}

async function loadReportBook(runDir: string): Promise<ReportBook> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(runDir, "vulnerabilities.json"), "utf8"),
    );
    return new ReportBook(parseVulnerabilityList(parsed).vulnerabilities);
  } catch {
    return new ReportBook();
  }
}

/** Lazily created task sandbox; Docker is contacted only on first command. */
class TaskShellSession implements ShellToolPort, ProcessToolPort {
  private readonly manager: SandboxManager;
  private readonly runner: ShellRunner;
  private readonly files: FileReader;
  private readonly writer: FileWriter;
  private readonly processes: ShellProcessManager;
  private containerId: string | undefined;
  private opening: Promise<string> | undefined;
  private network: TaskNetwork | undefined;
  private catalog: ToolCatalog | undefined;
  private loadingCatalog: Promise<ToolCatalog> | undefined;
  private closed = false;

  constructor(
    private readonly options: {
      task: TaskRecord;
      spec?: TaskSpec;
      image: string;
      docker: DockerPort;
      toolsFile?: string;
    },
  ) {
    this.manager = new SandboxManager({
      docker: options.docker,
      defaultImage: options.image,
      ...(options.spec?.sandbox?.extra_hosts === undefined
        ? {}
        : { extraHosts: options.spec.sandbox.extra_hosts }),
    });
    this.runner = new ShellRunner(options.docker);
    this.files = new FileReader(options.docker);
    this.writer = new FileWriter(options.docker);
    this.processes = new ShellProcessManager(options.docker);
  }

  async run(input: { command: string; workingDir?: string; timeoutMs?: number }): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
    durationMs: number;
  }> {
    const containerId = await this.ensure();
    return this.runner.run({
      containerId,
      command: input.command,
      workingDir: input.workingDir ?? SANDBOX_WORKSPACE_DIR,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    });
  }

  async readFile(input: {
    path: string;
    maxBytes?: number;
  }): Promise<{ path: string; size: number; truncated: boolean; text: string }> {
    const containerId = await this.ensure();
    const file = await this.files.readText({
      containerId,
      path: input.path,
      ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
    });
    return { path: file.path, size: file.size, truncated: file.truncated, text: file.text };
  }

  async writeFile(input: {
    path: string;
    content: string;
    encoding?: "utf8" | "base64";
    mode?: number;
    maxBytes?: number;
  }): Promise<{ path: string; size: number }> {
    const containerId = await this.ensure();
    return this.writer.writeFile({ containerId, ...input });
  }

  async start(input: ProcessStartInput): Promise<ProcessExecResult> {
    const containerId = await this.ensure();
    return this.processes.start({
      ...input,
      containerId,
      workingDir: input.workingDir ?? SANDBOX_WORKSPACE_DIR,
    });
  }

  async write(sessionId: string, chars: string): Promise<ProcessWriteResult> {
    return this.processes.write(sessionId, chars);
  }

  async read(sessionId: string, maxBytes?: number): Promise<ProcessReadResult> {
    return this.processes.read(sessionId, maxBytes);
  }

  async stop(sessionId: string): Promise<ProcessStopResult> {
    return this.processes.stop(sessionId);
  }

  /**
   * Stop and release every resource owned by this task. Sets the closed flag
   * first so an in-flight `open()` cannot publish a container afterwards.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    const opening = this.opening;
    if (opening !== undefined) await opening.catch(() => undefined);
    await this.processes.closeAll().catch(() => undefined);

    const failures: unknown[] = [];
    const containerId = this.containerId;
    this.containerId = undefined;
    if (containerId !== undefined) {
      try {
        await this.manager.destroy(containerId);
      } catch (error) {
        failures.push(error);
      }
    }

    const network = this.network;
    this.network = undefined;
    if (network !== undefined) {
      try {
        await network.remove();
      } catch (error) {
        failures.push(error);
      }
    }

    if (failures.length > 0) {
      // Label-based sweep also catches containers/networks whose id we lost
      // (for example during an interrupted open) or a transient destroy error.
      await this.manager.cleanupTask(this.options.task.id).catch(() => undefined);
      await cleanupTaskNetworks(this.options.docker, this.options.task.id).catch(() => undefined);
    }
  }

  private ensure(): Promise<string> {
    if (this.closed) {
      return Promise.reject(new AttackgraphError("SANDBOX_ERROR", "沙箱会话已关闭"));
    }
    if (this.containerId !== undefined) return Promise.resolve(this.containerId);
    if (this.opening !== undefined) return this.opening;
    this.opening = this.open().catch((error: unknown) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  /** Read the display-only catalog directly from the host config file. */
  async prepareCatalog(): Promise<ToolCatalog> {
    if (this.catalog !== undefined) return this.catalog;
    if (this.loadingCatalog !== undefined) return this.loadingCatalog;
    this.loadingCatalog = this.loadCatalog().catch((error: unknown) => {
      this.loadingCatalog = undefined;
      throw error;
    });
    return this.loadingCatalog;
  }

  private async loadCatalog(): Promise<ToolCatalog> {
    const path = this.options.toolsFile;
    if (path === undefined) return EMPTY_TOOL_CATALOG;

    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_TOOL_CATALOG;
      throw new AttackgraphError("SANDBOX_ERROR", "无法读取工具目录", {
        path,
        reason: error instanceof Error ? error.message : String(error),
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new AttackgraphError("SANDBOX_ERROR", "工具目录不是有效 JSON", {
        path,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    this.catalog = parseToolCatalog(parsed);
    return this.catalog;
  }

  private async open(): Promise<string> {
    await this.manager.ensureAvailable();
    // The host directory is task-specific; the container path never changes.
    const workspaceDir = join(this.options.task.runDir, TASK_RUN_DIRS.workspace);
    await mkdir(workspaceDir, { recursive: true });

    let network: TaskNetwork | undefined;
    let sandboxId: string | undefined;
    try {
      network = await createTaskNetwork(this.options.docker, this.options.task.id);
      const sandbox = await this.manager.create({
        taskId: this.options.task.id,
        command: ["sleep", "infinity"],
        workingDir: SANDBOX_WORKSPACE_DIR,
        network: network.name,
        mounts: [{ source: workspaceDir, target: SANDBOX_WORKSPACE_DIR }],
        ...(this.options.spec?.sandbox?.env === undefined
          ? {}
          : { env: this.options.spec.sandbox.env }),
      });
      sandboxId = sandbox.id;
      await this.manager.start(sandbox.id);
      // Fail on first sandbox use if the image cannot write the fixed
      // workspace. There is no host-side fallback path.
      const probe = await this.runner.run({
        containerId: sandbox.id,
        command: `test -w ${SANDBOX_WORKSPACE_DIR}`,
        workingDir: SANDBOX_WORKSPACE_DIR,
        timeoutMs: 10_000,
      });
      if (probe.exitCode !== 0) {
        throw new AttackgraphError("SANDBOX_ERROR", "工具集镜像预检失败：/workspace 必须可写", {
          exitCode: probe.exitCode,
          stderr: probe.stderr.slice(0, 1000),
        });
      }
      // `close()` may have run while Docker was creating the resources; if so,
      // release what was just created instead of publishing it.
      if (this.closed) {
        await this.manager.destroy(sandbox.id).catch(() => undefined);
        await network.remove().catch(() => undefined);
        sandboxId = undefined;
        network = undefined;
        throw new AttackgraphError("SANDBOX_ERROR", "沙箱会话在启动过程中被关闭");
      }

      this.network = network;
      this.containerId = sandbox.id;
      return sandbox.id;
    } catch (error) {
      if (sandboxId !== undefined) await this.manager.destroy(sandboxId).catch(() => undefined);
      await network?.remove().catch(() => undefined);
      throw error;
    }
  }
}

export class AgentTaskExecutor implements TaskExecutor {
  private readonly skills: SkillCatalog;
  private dockerPort: DockerPort | undefined;

  constructor(private readonly options: AgentTaskExecutorOptions = {}) {
    this.skills =
      options.skills ??
      (options.skillsDir === undefined
        ? EMPTY_SKILL_CATALOG
        : new SkillRegistry(options.skillsDir));
  }

  private getDocker(): DockerPort {
    if (this.options.docker !== undefined) return this.options.docker;
    this.dockerPort ??= createDockerPort();
    return this.dockerPort;
  }

  /**
   * Startup recovery: no task is auto-resumed, so every managed container and
   * network is a leftover from a previous process or a crash. Docker being
   * unavailable is not fatal here; tasks still fail later on first use.
   */
  async reap(): Promise<void> {
    const docker = this.getDocker();
    try {
      await docker.ping();
    } catch {
      return;
    }
    const manager = new SandboxManager({ docker });
    await manager.cleanupManagedContainers().catch(() => []);
    await cleanupManagedNetworks(docker).catch(() => []);
  }

  async start(request: TaskExecutionRequest): Promise<TaskExecutionControl> {
    const { task, spec, events, store } = request;
    const runDir = task.runDir;
    const now = this.options.now ?? (() => new Date());
    const control = new AgentControl();
    const reports = await loadReportBook(runDir);

    // Resolve config per start: the user may have just saved the API key or
    // changed the default image in the config page, without restarting.
    const liveConfig = await this.options.configStore?.providerSettings();
    const modelConfig =
      liveConfig === undefined
        ? this.options.modelConfig
        : toModelProviderSettings(liveConfig.model);
    const defaultImage =
      liveConfig === undefined ? this.options.toolsetImage : liveConfig.sandbox?.image;

    const sandboxImage = spec?.sandbox?.image ?? defaultImage;
    const shell =
      sandboxImage === undefined
        ? undefined
        : new TaskShellSession({
            task,
            ...(spec === undefined ? {} : { spec }),
            image: sandboxImage,
            docker: this.getDocker(),
            ...(this.options.toolsFile === undefined ? {} : { toolsFile: this.options.toolsFile }),
          });
    // No sandbox image means no action tools at all. Every command and network
    // path stays inside the task sandbox; there is no host-side fallback.
    const actionTools =
      shell === undefined ? [] : [...createShellTools(shell), ...createProcessTools(shell)];
    // The image's catalog is display only: it is validated and rendered into
    // the system prompt so the model can compose `run_command` invocations.
    // A malformed catalog aborts task start instead of degrading.
    const toolCatalog = shell === undefined ? [] : (await shell.prepareCatalog()).tools;

    const providerBundle =
      this.options.modelProvider === undefined
        ? this.options.runnerFactory === undefined
          ? createModelProvider(task.model, modelConfig)
          : undefined
        : { provider: this.options.modelProvider, modelName: parseModelRef(task.model).model };
    const modelName = providerBundle?.modelName ?? parseModelRef(task.model).model;
    const resolved = providerBundle?.provider;

    const rootStore =
      store.chain === task.chains[0]
        ? store
        : createEventGraphToolStore(events, task.chains[0] ?? "root", store.agent);
    const runtimeTools = actionTools;

    // Durable mailbox shared with the user-proxy service through the run dir.
    const messageBus = new AgentMessageBus({
      path: join(runDir, AGENT_MESSAGE_LOG),
      now,
    });
    const presence = new AgentPresence();
    presence.register({
      id: "root",
      name: "root",
      chain: rootStore.chain,
      role: "root",
    });
    const communication = createCommunicationTool({
      bus: messageBus,
      presence,
      sender: { id: "root", name: "root", chain: rootStore.chain, role: "root" },
      store: rootStore,
    });

    // Every task runs as a multi-agent engagement: the root orchestrates and
    // can spawn specialist subagents on their own chains.
    const storeFor = (context: { chain: string; agent: string }) =>
      createEventGraphToolStore(events, context.chain, context.agent);
    const subagents = new LoopSubAgentExecutor({
      task: {
        targets: task.targets,
        ...(this.options.language === undefined ? {} : { language: this.options.language }),
      },
      model: modelName,
      storeFor,
      ...(resolved === undefined ? {} : { modelProvider: resolved }),
      reports,
      control,
      extraTools: runtimeTools,
      ...(toolCatalog.length === 0 ? {} : { toolCatalog }),
      bus: messageBus,
      presence,
    });
    const coordinator = new MultiAgentCoordinator({
      parentStore: rootStore,
      executor: subagents,
      skills: this.skills,
      signal: () => control.signal,
      now,
    });

    const extraTools = [...runtimeTools, createCreateAgentTool(coordinator), communication];
    const agent = createTaskAgent({
      name: task.name,
      chain: rootStore.chain,
      targets: task.targets,
      model: modelName,
      store: rootStore,
      reports,
      skillCatalog: this.skills.list(),
      ...(this.options.language === undefined ? {} : { language: this.options.language }),
      ...(toolCatalog.length === 0 ? {} : { toolCatalog }),
      ...(extraTools.length === 0 ? {} : { extraTools }),
    });
    const runner =
      this.options.runnerFactory?.(agent, request) ??
      new SdkAgentRunner(agent, resolved === undefined ? {} : { modelProvider: resolved });
    const loop = new SingleAgentLoop({
      runner,
      prompt:
        request.resume === true
          ? buildTaskResumePrompt(taskPromptOptions(task, shell, spec?.description))
          : buildTaskStartPrompt(taskPromptOptions(task, shell, spec?.description)),
      control,
      projection: () => rootStore.projection(),
      inputFilter: createMessageDeliveryFilter({
        bus: messageBus,
        agentId: "root",
        chain: rootStore.chain,
        store: rootStore,
        includeOrphans: true,
        activeChain: (chain) => presence.activeChains().has(chain),
      }),
    });

    const result = this.execute(request, loop, reports, shell, now);
    return {
      result,
      pause: () => {
        loop.requestPause();
      },
      cancel: (reason?: string) => {
        loop.requestCancel(reason);
      },
    };
  }

  private async execute(
    request: TaskExecutionRequest,
    loop: SingleAgentLoop,
    reports: ReportBook,
    shell: TaskShellSession | undefined,
    now: () => Date,
  ): Promise<TaskExecutionOutcome> {
    try {
      const result = await loop.start();
      if (
        result.status === "completed" ||
        result.status === "error" ||
        result.status === "paused"
      ) {
        await this.persistReports(request, reports, now());
      }
      return {
        status: result.status,
        ...(result.output === undefined ? {} : { output: result.output }),
        ...(result.error === undefined ? {} : { error: result.error }),
      };
    } catch (error) {
      return {
        status: "error",
        error: {
          code: "AGENT_ERROR",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    } finally {
      await shell?.close();
    }
  }

  private async persistReports(
    request: TaskExecutionRequest,
    reports: ReportBook,
    generatedAt: Date,
  ): Promise<void> {
    const all = reports.all();
    const timestamp = generatedAt.toISOString();
    const runDir = request.task.runDir;
    await writeVulnerabilityArtifacts(runDir, all, {
      taskId: request.task.id,
      generatedAt: timestamp,
    });
    await writeSarif(runDir, all);
    await writeCoverageJson(runDir, {
      task_id: request.task.id,
      generated_at: timestamp,
      entries: [],
    });
    const summary = buildTaskSummary({
      task: { name: request.task.name, targets: request.task.targets },
      vulnerabilities: all,
      generatedAt: timestamp,
    });
    await writeTaskSummary(runDir, summary.sections, {
      task: { name: request.task.name, targets: request.task.targets },
      generatedAt: timestamp,
      vulnerabilityCount: all.length,
    });
  }
}
