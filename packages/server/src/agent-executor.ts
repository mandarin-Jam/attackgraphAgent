import { access, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AGENT_MESSAGE_LOG,
  AgentControl,
  AgentMessageBus,
  AgentPresence,
  type AgentRunPort,
  BudgetTracker,
  buildTaskResumePrompt,
  buildTaskStartPrompt,
  createCommunicationTool,
  createCreateAgentTool,
  createMessageDeliveryFilter,
  createModelProvider,
  createProcessTools,
  createShellTools,
  createTaskAgent,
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
  type SubAgentExecutor,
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
  QuotaManager,
  SANDBOX_WORKSPACE_DIR,
  SandboxManager,
  ShellProcessManager,
  ShellRunner,
  type TaskNetwork,
  TOOL_CATALOG_CONTAINER_PATH,
  type ToolCatalog,
} from "@attackgraph/sandbox";
import {
  AttackgraphError,
  DEFAULT_BUDGET,
  DEFAULT_CONCURRENCY,
  type GlobalLimits,
  type TaskRecord,
  type TaskSpec,
} from "@attackgraph/shared";
import type { Agent, ModelProvider } from "@openai/agents";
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
  /** Fake run port injection for tests. */
  runnerFactory?: (agent: Agent, request: TaskExecutionRequest) => AgentRunPort;
  /** Docker port override; defaults to the real daemon on first command. */
  docker?: DockerPort;
  language?: string;
  now?: () => Date;
  /** Global agent/sandbox ceilings (SVC-5, SBX-5). */
  limits?: GlobalLimits;
  /**
   * Toolset image used when a task omits `sandbox.image`. Setting this makes
   * all action tools run in the container instead of the host process.
   */
  toolsetImage?: string;
  /**
   * Working-directory tool catalog override. When the file exists, it is
   * mounted read-only over `/opt/attackgraph/tools.json` for every task.
   */
  toolsFile?: string;
  /** Repo skill catalog; defaults to `packages/agent/skills`. */
  skills?: SkillCatalog;
  /** Directory seeded with skill packs (for example `~/.config/attackgraph/skills`). */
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

  constructor(
    private readonly options: {
      task: TaskRecord;
      spec?: TaskSpec;
      image: string;
      docker: DockerPort;
      quota?: QuotaManager;
      toolsFile?: string;
    },
  ) {
    this.manager = new SandboxManager({
      docker: options.docker,
      defaultImage: options.image,
      ...(options.spec?.sandbox?.extra_hosts === undefined
        ? {}
        : { extraHosts: options.spec.sandbox.extra_hosts }),
      ...(options.quota === undefined ? {} : { quota: options.quota }),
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

  async close(): Promise<void> {
    await this.processes.closeAll();
    if (this.containerId !== undefined) {
      await this.manager.destroy(this.containerId).catch(() => undefined);
      this.containerId = undefined;
    }
    if (this.network !== undefined) {
      const network = this.network;
      this.network = undefined;
      await network.remove().catch(() => undefined);
    }
  }

  private ensure(): Promise<string> {
    if (this.containerId !== undefined) return Promise.resolve(this.containerId);
    if (this.opening !== undefined) return this.opening;
    this.opening = this.open().catch((error: unknown) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  /**
   * Start the sandbox and read the display-only tool catalog declared by the
   * image or by the working-directory override file.
   */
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
    const containerId = await this.ensure();
    const result = await this.runner.run({
      containerId,
      command: `cat ${TOOL_CATALOG_CONTAINER_PATH}`,
      workingDir: SANDBOX_WORKSPACE_DIR,
      timeoutMs: 10_000,
    });
    // A catalog is optional: images without one still expose shell tools.
    if (result.exitCode !== 0) return EMPTY_TOOL_CATALOG;
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch (error) {
      throw new AttackgraphError("SANDBOX_ERROR", "工具目录不是有效 JSON", {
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
    // The override is shared by every task in this working directory.
    const toolsFile = this.options.toolsFile;
    let toolsCatalog = false;
    if (toolsFile !== undefined) {
      try {
        await access(toolsFile);
        toolsCatalog = true;
      } catch {
        // Images may instead bake /opt/attackgraph/tools.json into the image.
      }
    }

    let network: TaskNetwork | undefined;
    let sandboxId: string | undefined;
    try {
      network = await createTaskNetwork(this.options.docker, this.options.task.id);
      const sandbox = await this.manager.create({
        taskId: this.options.task.id,
        command: ["sleep", "infinity"],
        workingDir: SANDBOX_WORKSPACE_DIR,
        network: network.name,
        mounts: [
          { source: workspaceDir, target: SANDBOX_WORKSPACE_DIR },
          ...(toolsCatalog && toolsFile !== undefined
            ? [
                {
                  source: toolsFile,
                  target: TOOL_CATALOG_CONTAINER_PATH,
                  readOnly: true,
                },
              ]
            : []),
        ],
        ...(this.options.spec?.sandbox?.env === undefined
          ? {}
          : { env: this.options.spec.sandbox.env }),
        ...(this.options.spec?.concurrency === undefined
          ? {}
          : { taskMaxSandboxes: this.options.spec.concurrency.max_sandboxes }),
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
  private readonly quota: QuotaManager | undefined;
  private readonly skills: SkillCatalog;

  constructor(private readonly options: AgentTaskExecutorOptions = {}) {
    this.quota = options.limits === undefined ? undefined : new QuotaManager(options.limits);
    this.skills = options.skills ?? new SkillRegistry(options.skillsDir);
  }

  async start(request: TaskExecutionRequest): Promise<TaskExecutionControl> {
    const { task, spec, events, store } = request;
    const runDir = task.runDir;
    const now = this.options.now ?? (() => new Date());
    const control = new AgentControl();
    const reports = await loadReportBook(runDir);
    const budget = new BudgetTracker(spec?.budget ?? DEFAULT_BUDGET);

    const configuredToolset = (
      this.options.toolsetImage ?? process.env.ATTACKGRAPH_TOOLSET_IMAGE
    )?.trim();
    const sandboxImage =
      spec?.sandbox?.image ?? (configuredToolset === "" ? undefined : configuredToolset);
    const shell =
      sandboxImage === undefined
        ? undefined
        : new TaskShellSession({
            task,
            ...(spec === undefined ? {} : { spec }),
            image: sandboxImage,
            docker: this.options.docker ?? createDockerPort(),
            ...(this.quota === undefined ? {} : { quota: this.quota }),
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
          ? createModelProvider(task.model)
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

    let coordinator: MultiAgentCoordinator | undefined;
    if (task.mode === "multi") {
      const storeFor = (context: { chain: string; agent: string }) =>
        createEventGraphToolStore(events, context.chain, context.agent);
      const subagents = new LoopSubAgentExecutor({
        task: {
          targets: task.targets,
          mode: task.mode,
          ...(this.options.language === undefined ? {} : { language: this.options.language }),
        },
        model: modelName,
        storeFor,
        // Subagents share the task budget; multi-agent runs cannot multiply
        // the configured turn/USD ceiling.
        budgetFor: () => budget,
        ...(resolved === undefined ? {} : { modelProvider: resolved }),
        reports,
        control,
        extraTools: runtimeTools,
        ...(toolCatalog.length === 0 ? {} : { toolCatalog }),
        bus: messageBus,
        presence,
      });
      coordinator = new MultiAgentCoordinator({
        parentStore: rootStore,
        executor: this.withAgentQuota(subagents, task.id, spec),
        skills: this.skills,
        maxAgents: spec?.concurrency?.max_agents ?? DEFAULT_CONCURRENCY.max_agents,
        signal: control.signal,
        now,
      });
    }

    const extraTools = [
      ...runtimeTools,
      ...(coordinator === undefined ? [] : [createCreateAgentTool(coordinator)]),
      communication,
    ];
    const agent = createTaskAgent({
      name: task.name,
      chain: rootStore.chain,
      targets: task.targets,
      mode: task.mode,
      model: modelName,
      store: rootStore,
      reports,
      ...(task.mode === "multi" ? { skillCatalog: this.skills.list() } : {}),
      ...(this.options.language === undefined ? {} : { language: this.options.language }),
      ...(toolCatalog.length === 0 ? {} : { toolCatalog }),
      ...(extraTools.length === 0 ? {} : { extraTools }),
    });
    const runner =
      this.options.runnerFactory?.(agent, request) ??
      new SdkAgentRunner(agent, resolved === undefined ? {} : { modelProvider: resolved });
    const loop = new SingleAgentLoop({
      runner,
      budget,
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
    const taskLease = this.quota?.acquireTask(request.task.id);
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
      taskLease?.release();
    }
  }

  /** SBX-5: bound subagents by both per-task and global ceilings. */
  private withAgentQuota(
    inner: SubAgentExecutor,
    taskId: string,
    spec: TaskSpec | undefined,
  ): SubAgentExecutor {
    const quota = this.quota;
    if (quota === undefined) return inner;
    return {
      run: async (context) => {
        const lease = quota.acquireAgent(taskId, context.id, {
          taskMaxAgents: spec?.concurrency?.max_agents ?? DEFAULT_CONCURRENCY.max_agents,
        });
        try {
          return await inner.run(context);
        } finally {
          lease.release();
        }
      },
    };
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
