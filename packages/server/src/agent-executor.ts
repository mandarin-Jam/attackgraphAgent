import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  AgentControl,
  AgentPresence,
  type AgentRunPort,
  appendOperatorFallbackReply,
  buildTaskResumePrompt,
  buildTaskStartPrompt,
  createCommunicationTool,
  createCreateAgentTool,
  createModelProvider,
  createOperatorReplyGuard,
  createOperatorTurnFilter,
  createProcessTools,
  createTaskAgent,
  EMPTY_SKILL_CATALOG,
  enabledMcpServers,
  LoopTaskAgentExecutor,
  MultiAgentCoordinator,
  mcpToolsForEndpoints,
  type OpenMcpResult,
  type OperatorPending,
  openMcpServers,
  type ProcessStartInput,
  type ProcessToolPort,
  parseModelRef,
  SdkAgentRunner,
  SingleAgentLoop,
  type SkillCatalog,
  SkillRegistry,
} from "@attackgraph/agent";
import {
  buildTaskSummary,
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
  type ProcessExecResult,
  type ProcessReadResult,
  type ProcessStopResult,
  type ProcessWriteResult,
  parseToolCatalog,
  SANDBOX_TOOL_CATALOG_PATH,
  SANDBOX_WORKSPACE_DIR,
  SandboxManager,
  ShellProcessManager,
  ShellRunner,
  type TaskNetwork,
  type ToolCatalog,
} from "@attackgraph/sandbox";
import {
  AttackgraphError,
  type McpServerConfig,
  type ModelProviderSettings,
  type StagedAttachment,
  type TaskRecord,
  type TaskSpec,
  toModelProviderSettings,
} from "@attackgraph/shared";
import type { Agent, FunctionTool, ModelProvider, ToolInputParameters } from "@openai/agents";
import type { ConfigStore } from "./config-store.js";
import {
  createEventGraphToolStore,
  type SandboxShellTarget,
  type TaskActivityHandler,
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
  /** Pre-built skill catalog; takes precedence over `skillsDir`. */
  skills?: SkillCatalog;
  /** User skill directory, normally `~/.config/attackgraph/skills`. */
  skillsDir?: string;
}

/** Forward live activity only when the caller subscribed to it. */
function activityOptions(request: TaskExecutionRequest): { onActivity?: TaskActivityHandler } {
  return request.onActivity === undefined ? {} : { onActivity: request.onActivity };
}

/** Last node on the composer chain, used to reference the fallback reply. */
function latestNodeId(store: {
  projection: () => { nodes: readonly { id: string }[] };
}): string | undefined {
  const nodes = store.projection().nodes;
  return nodes.length === 0 ? undefined : nodes[nodes.length - 1]?.id;
}

function taskPromptOptions(
  task: TaskRecord,
  shell: TaskShellSession | undefined,
  description: string | undefined,
  attachments: readonly StagedAttachment[] | undefined,
) {
  return {
    taskName: task.name,
    targets: task.targets,
    ...(description === undefined ? {} : { description }),
    ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
    capabilities: {
      shell: shell !== undefined,
      processes: shell !== undefined,
    },
  };
}

/**
 * Task sandbox session. Opened eagerly when the task starts and kept alive
 * across pauses; only terminal outcomes destroy the container.
 */
class TaskShellSession implements ProcessToolPort {
  private readonly manager: SandboxManager;
  private readonly runner: ShellRunner;
  private readonly processes: ShellProcessManager;
  private containerId: string | undefined;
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
    this.processes = new ShellProcessManager(options.docker);
  }

  /** Create the container once; later calls (resume) are no-ops. */
  async open(): Promise<void> {
    if (this.closed) {
      throw new AttackgraphError("SANDBOX_ERROR", "沙箱会话已关闭");
    }
    if (this.containerId !== undefined) return;

    await this.manager.ensureAvailable();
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
      if (this.closed) {
        throw new AttackgraphError("SANDBOX_ERROR", "沙箱会话在启动过程中被关闭");
      }
      this.network = network;
      this.containerId = sandbox.id;
    } catch (error) {
      if (sandboxId !== undefined) await this.manager.destroy(sandboxId).catch(() => undefined);
      await network?.remove().catch(() => undefined);
      throw error;
    }
  }

  private requireContainer(): string {
    if (this.containerId === undefined) {
      throw new AttackgraphError("SANDBOX_ERROR", "沙箱尚未创建");
    }
    return this.containerId;
  }

  /** Container handle for host-side terminal bridges. */
  container(): string {
    return this.requireContainer();
  }

  async start(input: ProcessStartInput): Promise<ProcessExecResult> {
    return this.processes.start({
      ...input,
      containerId: this.requireContainer(),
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

  /** Stop and release every resource owned by this task. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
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
      await this.manager.cleanupTask(this.options.task.id).catch(() => undefined);
      await cleanupTaskNetworks(this.options.docker, this.options.task.id).catch(() => undefined);
    }
  }

  /** Read the display-only catalog from the sandbox image. */
  async prepareCatalog(): Promise<ToolCatalog> {
    if (this.catalog !== undefined) return this.catalog;
    if (this.loadingCatalog !== undefined) return this.loadingCatalog;
    this.loadingCatalog = this.loadCatalog().catch((error) => {
      this.loadingCatalog = undefined;
      throw error;
    });
    return this.loadingCatalog;
  }

  private async loadCatalog(): Promise<ToolCatalog> {
    const result = await this.runner.run({
      containerId: this.requireContainer(),
      command: `cat ${SANDBOX_TOOL_CATALOG_PATH}`,
      timeoutMs: 10_000,
      maxOutputBytes: 1_048_576,
    });
    // Images without a catalog simply contribute no prompt entries.
    if (result.exitCode !== 0) return EMPTY_TOOL_CATALOG;

    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch (error) {
      throw new AttackgraphError("SANDBOX_ERROR", "工具目录不是有效 JSON", {
        path: SANDBOX_TOOL_CATALOG_PATH,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    this.catalog = parseToolCatalog(parsed);
    return this.catalog;
  }
}
export class AgentTaskExecutor implements TaskExecutor {
  private readonly skills: SkillCatalog;
  private readonly sandboxes = new Map<string, TaskShellSession>();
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
      // Docker can hang on a stale socket; reap is best effort, so bound it.
      await withTimeout(docker.ping(), 1000);
    } catch {
      return;
    }
    const manager = new SandboxManager({ docker });
    await manager.cleanupManagedContainers().catch(() => []);
    await cleanupManagedNetworks(docker).catch(() => []);
  }

  async start(request: TaskExecutionRequest): Promise<TaskExecutionControl> {
    const { task, spec, events, store } = request;
    const now = this.options.now ?? (() => new Date());
    const control = new AgentControl();
    const reports = new ReportBook(request.vulnerabilities?.initial ?? [], {
      onCreated: (report) => request.vulnerabilities?.save(report),
    });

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
    const shell = await this.openSandbox(task, spec, sandboxImage);
    // No sandbox image means no action tools at all. Every command and network
    // path stays inside the task sandbox; there is no host-side fallback.
    const actionTools = shell === undefined ? [] : createProcessTools(shell);
    // The image's catalog is display only: it is validated and rendered into
    // the system prompt so the model can compose `exec_command` invocations.
    // A malformed catalog aborts task start instead of degrading.
    const toolCatalog = shell === undefined ? [] : (await shell.prepareCatalog()).tools;

    // MCP servers are opened per run (config may have changed since last run)
    // and closed when this run settles; run-scoped so there is no leak.
    const openedMcp =
      request.mcp === undefined && liveConfig !== undefined
        ? await this.openMcp(liveConfig.mcp?.servers)
        : undefined;
    // Only our own run-scoped set is closed later (see `request.mcp` below).
    const mcp =
      request.mcp ??
      (openedMcp === undefined
        ? undefined
        : { endpoints: openedMcp.endpoints, close: openedMcp.close });
    const mcpTools = request.mcpTools ?? (openedMcp === undefined ? [] : await openedMcp.tools());
    // Display-only listing so the system prompt names each MCP tool.
    const mcpToolCatalog = mcpTools.map((item) => ({
      name: item.name,
      description: item.description ?? "",
    }));

    const providerBundle =
      this.options.modelProvider === undefined
        ? this.options.runnerFactory === undefined
          ? createModelProvider(task.model, modelConfig)
          : undefined
        : { provider: this.options.modelProvider, modelName: parseModelRef(task.model).model };
    const modelName = providerBundle?.modelName ?? parseModelRef(task.model).model;
    const resolved = providerBundle?.provider;

    const composerStore =
      store.chain === task.chains[0]
        ? store
        : createEventGraphToolStore(events, task.chains[0] ?? "composer", store.agent);
    const runtimeTools = actionTools;

    // Durable mailbox owned by TaskService; shared with the chat panel and
    // every agent of this task.
    const mailbox = request.mailbox;
    const presence = new AgentPresence();
    presence.register({
      id: "composer",
      name: "composer",
      chain: composerStore.chain,
      role: "composer",
    });
    const communication = createCommunicationTool({
      mailbox,
      presence,
      sender: { id: "composer", name: "composer", chain: composerStore.chain, role: "composer" },
    });

    // Every task runs as a multi-agent engagement: the composer orchestrates and
    // can spawn specialist taskAgents on their own chains.
    const storeFor = (context: { chain: string; agent: string }) =>
      createEventGraphToolStore(events, context.chain, context.agent);
    const taskAgents = new LoopTaskAgentExecutor({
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
      ...(mcpTools.length === 0 ? {} : { mcpTools }),
      ...(mcpToolCatalog.length === 0 ? {} : { mcpToolCatalog }),
      ...(toolCatalog.length === 0 ? {} : { toolCatalog }),
      mailbox,
      presence,
    });
    const coordinator = new MultiAgentCoordinator({
      parentStore: composerStore,
      executor: taskAgents,
      skills: this.skills,
      signal: () => control.signal,
      now,
    });

    const extraTools = [...runtimeTools, createCreateAgentTool(coordinator), communication];
    const agent = createTaskAgent({
      name: task.name,
      chain: composerStore.chain,
      targets: task.targets,
      model: modelName,
      store: composerStore,
      reports,
      skillCatalog: this.skills.list(),
      ...(this.options.language === undefined ? {} : { language: this.options.language }),
      ...(toolCatalog.length === 0 ? {} : { toolCatalog }),
      ...(extraTools.length === 0 ? {} : { extraTools }),
      ...(mcpTools.length === 0 ? {} : { mcpTools }),
      ...(mcpToolCatalog.length === 0 ? {} : { mcpToolCatalog }),
    });
    const runner =
      this.options.runnerFactory?.(agent, request) ??
      new SdkAgentRunner(agent, resolved === undefined ? {} : { modelProvider: resolved });
    // Anything the operator already sent is handled by this run's prompt/filter;
    // the guard only looks at requests that arrive after the run starts.
    const operatorBaseline = (await mailbox.readAll()).lastSeq;
    // Reset on every model turn so the oracle judges the *final* turn: an
    // earlier turn that answered the operator is superseded by whatever the
    // last turn did.
    let operatorPending: OperatorPending = { pending: false };
    const turnFilter = createOperatorTurnFilter({
      mailbox,
      agentId: "composer",
      chain: composerStore.chain,
      store: composerStore,
      onTurn: (pending) => {
        operatorPending = pending;
      },
    });
    const replyGuard = createOperatorReplyGuard({
      mailbox,
      agentId: "composer",
      baselineSeq: () => operatorBaseline,
      waiting: () => operatorPending.waiting === true,
      // Only the SDK runner retains the raw model turn; a custom/fake runner
      // answers nothing, so the guard falls back to the chat-reply check.
      finalTurn: async () =>
        typeof (runner as { finalTurnText?: unknown }).finalTurnText === "function"
          ? (runner as SdkAgentRunner).finalTurnText()
          : undefined,
    });
    const loop = new SingleAgentLoop({
      runner,
      prompt:
        request.resume === true
          ? buildTaskResumePrompt({
              ...taskPromptOptions(task, shell, spec?.description, request.stagedAttachments),
              ...(request.awaitingInstruction === true ? { awaitingInstruction: true } : {}),
            })
          : buildTaskStartPrompt(
              taskPromptOptions(task, shell, spec?.description, request.stagedAttachments),
            ),
      control,
      projection: () => composerStore.projection(),
      inputFilter: turnFilter,
      replyGuard,
      ...activityOptions(request),
    });

    const result = this.execute(request, loop, reports, now).then(async (settled) => {
      // Last line of defense: a graph-only turn still leaves a visible chat
      // reply, so the operator never gets a silent answer.
      if (settled.status === "completed" && settled.error?.code === "REPLY_MISSING") {
        const nodeId = latestNodeId(composerStore);
        await appendOperatorFallbackReply({
          mailbox,
          agentId: "composer",
          agentName: "composer",
          chain: composerStore.chain,
          ...(nodeId === undefined ? {} : { refs: [`${composerStore.chain}/${nodeId}`] }),
        }).catch(() => undefined);
      }
      return settled;
    });
    // Only close servers this run opened; a caller-provided set owns its own.
    if (request.mcp === undefined) {
      result.then(
        () => mcp?.close(),
        () => mcp?.close(),
      );
    }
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

  /**
   * Connect the configured MCP servers and wrap their tools for the model.
   * Failures are logged and skipped so a broken server never blocks a task.
   */
  private async openMcp(servers: readonly McpServerConfig[] | undefined): Promise<
    | (OpenMcpResult & {
        tools: () => Promise<FunctionTool<unknown, ToolInputParameters, unknown>[]>;
      })
    | undefined
  > {
    if (servers === undefined || enabledMcpServers(servers).length === 0) return undefined;
    const opened = await openMcpServers(servers, {
      onError: (server, error) => {
        console.warn(
          `[mcp] 连接 ${server} 失败：${error instanceof Error ? error.message : error}`,
        );
      },
    });
    let cached: FunctionTool<unknown, ToolInputParameters, unknown>[] | undefined;
    return {
      ...opened,
      tools: async () => {
        cached ??= await mcpToolsForEndpoints(opened.endpoints, {
          onError: (server, toolName, error) => {
            console.warn(
              `[mcp] ${server}/${toolName} 调用失败：${error instanceof Error ? error.message : error}`,
            );
          },
        });
        return cached;
      },
    };
  }

  /** Open the task sandbox eagerly, reusing it across pause/resume. */
  private async openSandbox(
    task: TaskRecord,
    spec: TaskSpec | undefined,
    image: string | undefined,
  ): Promise<TaskShellSession | undefined> {
    if (image === undefined) return undefined;
    const existing = this.sandboxes.get(task.id);
    if (existing !== undefined) {
      await existing.open();
      return existing;
    }
    const shell = new TaskShellSession({
      task,
      ...(spec === undefined ? {} : { spec }),
      image,
      docker: this.getDocker(),
    });
    this.sandboxes.set(task.id, shell);
    try {
      await shell.open();
      return shell;
    } catch (error) {
      this.sandboxes.delete(task.id);
      await shell.close().catch(() => undefined);
      throw error;
    }
  }

  private async releaseSandbox(taskId: string): Promise<void> {
    const shell = this.sandboxes.get(taskId);
    if (shell === undefined) return;
    this.sandboxes.delete(taskId);
    await shell.close();
  }

  /** Task deletion: close a paused task's retained sandbox. */
  async dispose(taskId: string): Promise<void> {
    await this.releaseSandbox(taskId);
  }

  /**
   * Application shutdown: paused tasks keep their containers while the app is
   * alive, but must not leak them across process exit. The next resume starts
   * from an empty map and therefore rebuilds container resources.
   */
  async shutdown(): Promise<void> {
    const shells = [...this.sandboxes.values()];
    this.sandboxes.clear();
    await Promise.allSettled(shells.map((shell) => shell.close()));
  }

  /** Container id for the host-side ttyd terminal. */
  async shellTarget(taskId: string): Promise<SandboxShellTarget> {
    return { containerId: this.requireShell(taskId).container() };
  }

  private requireShell(taskId: string): TaskShellSession {
    const shell = this.sandboxes.get(taskId);
    if (shell === undefined) {
      throw new AttackgraphError(
        "INVALID_STATE",
        "任务沙箱未启动；请先启动或恢复任务，再打开沙箱终端",
        { task: taskId },
      );
    }
    return shell;
  }

  private async execute(
    request: TaskExecutionRequest,
    loop: SingleAgentLoop,
    reports: ReportBook,
    now: () => Date,
  ): Promise<TaskExecutionOutcome> {
    let keepSandbox = false;
    try {
      const result = await loop.start();
      // Keep the container when the task can continue: paused, or completed
      // (the agent summarized and waits for instructions). It is released on
      // archive, cancel, error, or app shutdown.
      keepSandbox = result.status === "paused" || result.status === "completed";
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
      // Paused runs keep the container and process sessions alive.
      if (!keepSandbox) await this.releaseSandbox(request.task.id);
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

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
