import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AgentControl,
  type AgentRunPort,
  type BrowserClickInput,
  type BrowserContentInput,
  type BrowserNavigateInput,
  type BrowserScreenshotInput,
  type BrowserScreenshotResult,
  type BrowserToolPort,
  type BrowserToolSnapshot,
  type BrowserTypeInput,
  BudgetTracker,
  buildTaskResumePrompt,
  buildTaskStartPrompt,
  createBrowserTools,
  createCreateAgentTool,
  createFlagTools,
  createHttpTools,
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
  type SubAgentExecutor,
} from "@attackgraph/agent";
import {
  buildTaskSummary,
  type FlagBook,
  loadFlagBook,
  parseVulnerabilityList,
  ReportBook,
  writeCoverageJson,
  writeFlags,
  writeSarif,
  writeTaskSummary,
  writeVulnerabilityArtifacts,
} from "@attackgraph/reports";
import {
  AuditLog,
  BrowserSession,
  createDockerPort,
  type DockerPort,
  FileReader,
  FileWriter,
  networkPolicyFor,
  type ProcessExecResult,
  type ProcessReadResult,
  type ProcessStopResult,
  type ProcessWriteResult,
  QuotaManager,
  SandboxManager,
  ShellProcessManager,
  ShellRunner,
  TargetScope,
} from "@attackgraph/sandbox";
import type {
  Budget,
  GlobalLimits,
  GraphProjection,
  TaskRecord,
  TaskSpec,
} from "@attackgraph/shared";
import type { Agent, ModelProvider } from "@openai/agents";
import { CdpBrowserPort } from "./browser-session.js";
import { TaskFlagService } from "./flag-service.js";
import { TaskHttpSession } from "./http-session.js";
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

export const DEFAULT_BUDGET: Budget = { max_usd: 20, max_turns: 200 };
const DEFAULT_MAX_AGENTS = 4;

export interface AgentTaskExecutorOptions {
  /** Optional model provider override; otherwise built from `task.model`. */
  modelProvider?: ModelProvider;
  /** Fake run port injection for tests. */
  runnerFactory?: (agent: Agent, request: TaskExecutionRequest) => AgentRunPort;
  /** Docker port override; defaults to the real daemon on first command. */
  docker?: DockerPort;
  /** Audit sink; defaults to `runs/<task>/audit.jsonl` when a sandbox is used. */
  auditFor?: (request: TaskExecutionRequest) => AuditLog | undefined;
  language?: string;
  now?: () => Date;
  /** Global agent/sandbox ceilings (SVC-5, SBX-5). */
  limits?: GlobalLimits;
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
      http: true,
      shell: shell !== undefined,
      files: shell !== undefined,
      processes: shell !== undefined,
      browser: shell?.browserEnabled === true,
      flagCapture: true,
    },
  };
}

function projectFor(store: { projection: () => GraphProjection }): () => GraphProjection {
  return () => store.projection();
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
class TaskShellSession implements ShellToolPort, ProcessToolPort, BrowserToolPort {
  readonly browserEnabled: boolean;
  private readonly manager: SandboxManager;
  private readonly runner: ShellRunner;
  private readonly files: FileReader;
  private readonly writer: FileWriter;
  private readonly processes: ShellProcessManager;
  private readonly audit: AuditLog | undefined;
  private containerId: string | undefined;
  private opening: Promise<string> | undefined;
  private browserSession: BrowserSession | undefined;
  private screenshotSequence = 0;

  constructor(
    private readonly options: {
      task: TaskRecord;
      spec: TaskSpec;
      docker: DockerPort;
      audit?: AuditLog;
      quota?: QuotaManager;
    },
  ) {
    this.manager = new SandboxManager({
      docker: options.docker,
      defaultImage: options.spec.sandbox?.image,
      ...(options.spec.sandbox?.resources === undefined
        ? {}
        : { resources: options.spec.sandbox.resources }),
      networkPolicy: networkPolicyFor(new TargetScope(options.task.targets), "bridge"),
      ...(options.spec.sandbox?.extra_hosts === undefined
        ? {}
        : { extraHosts: options.spec.sandbox.extra_hosts }),
      ...(options.quota === undefined ? {} : { quota: options.quota }),
    });
    this.runner = new ShellRunner(options.docker);
    this.files = new FileReader(options.docker);
    this.writer = new FileWriter(options.docker);
    this.processes = new ShellProcessManager(options.docker);
    this.audit = options.audit;
    this.browserEnabled = options.spec.sandbox?.browser === true;
  }

  async run(input: { command: string; workingDir?: string; timeoutMs?: number }): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
    durationMs: number;
  }> {
    const containerId = await this.ensure();
    await this.audit?.record({
      ts: new Date().toISOString(),
      taskId: this.options.task.id,
      action: "shell.exec",
      target: input.command.slice(0, 200),
      outcome: "allowed",
      detail: {
        ...(input.workingDir === undefined ? {} : { workingDir: input.workingDir }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      },
    });
    return this.runner.run({
      containerId,
      command: input.command,
      ...(input.workingDir === undefined ? {} : { workingDir: input.workingDir }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    });
  }

  async readFile(input: {
    path: string;
    maxBytes?: number;
  }): Promise<{ path: string; size: number; truncated: boolean; text: string }> {
    const containerId = await this.ensure();
    await this.audit?.record({
      ts: new Date().toISOString(),
      taskId: this.options.task.id,
      action: "file.read",
      target: input.path,
      outcome: "allowed",
      ...(input.maxBytes === undefined ? {} : { detail: { maxBytes: input.maxBytes } }),
    });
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
    await this.audit?.record({
      ts: new Date().toISOString(),
      taskId: this.options.task.id,
      action: "file.write",
      target: input.path,
      outcome: "allowed",
      detail: {
        ...(input.encoding === undefined ? {} : { encoding: input.encoding }),
        ...(input.mode === undefined ? {} : { mode: input.mode }),
      },
    });
    return this.writer.writeFile({ containerId, ...input });
  }

  async start(input: ProcessStartInput): Promise<ProcessExecResult> {
    const containerId = await this.ensure();
    await this.audit?.record({
      ts: new Date().toISOString(),
      taskId: this.options.task.id,
      action: "shell.exec",
      target: input.command.slice(0, 200),
      outcome: "allowed",
      detail: { mode: input.wait === true ? "wait" : "background" },
    });
    return this.processes.start({ containerId, ...input });
  }

  async write(sessionId: string, chars: string): Promise<ProcessWriteResult> {
    await this.audit?.record({
      ts: new Date().toISOString(),
      taskId: this.options.task.id,
      action: "shell.stdin",
      target: sessionId,
      outcome: "allowed",
      detail: { bytes: chars.length },
    });
    return this.processes.write(sessionId, chars);
  }

  async read(sessionId: string, maxBytes?: number): Promise<ProcessReadResult> {
    return this.processes.read(sessionId, maxBytes);
  }

  async stop(sessionId: string): Promise<ProcessStopResult> {
    await this.audit?.record({
      ts: new Date().toISOString(),
      taskId: this.options.task.id,
      action: "shell.stop",
      target: sessionId,
      outcome: "allowed",
    });
    return this.processes.stop(sessionId);
  }

  navigate(input: BrowserNavigateInput): Promise<BrowserToolSnapshot> {
    return this.ensureBrowser().navigate(input.url, {
      ...(input.waitUntil === undefined ? {} : { waitUntil: input.waitUntil }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.maxContentBytes === undefined ? {} : { maxContentBytes: input.maxContentBytes }),
    });
  }

  click(input: BrowserClickInput): Promise<BrowserToolSnapshot> {
    return this.ensureBrowser().click(input.selector, {
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.waitAfterMs === undefined ? {} : { waitAfterMs: input.waitAfterMs }),
    });
  }

  type(input: BrowserTypeInput): Promise<BrowserToolSnapshot> {
    return this.ensureBrowser().type(input.selector, input.text, {
      ...(input.submit === undefined ? {} : { submit: input.submit }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.waitAfterMs === undefined ? {} : { waitAfterMs: input.waitAfterMs }),
    });
  }

  content(input: BrowserContentInput = {}): Promise<BrowserToolSnapshot> {
    return this.ensureBrowser().content(input);
  }

  async screenshot(input: BrowserScreenshotInput = {}): Promise<BrowserScreenshotResult> {
    const fullPage = input.fullPage === true;
    const image = await this.ensureBrowser().screenshot(fullPage);
    const directory = join(this.options.task.runDir, "browser");
    await mkdir(directory, { recursive: true });
    const filename = `screenshot-${Date.now()}-${++this.screenshotSequence}.png`;
    await writeFile(join(directory, filename), image, { mode: 0o600 });
    return { path: join("browser", filename), size: image.byteLength, fullPage };
  }

  async close(): Promise<void> {
    await this.browserSession?.close().catch(() => undefined);
    this.browserSession = undefined;
    await this.processes.closeAll();
    if (this.containerId !== undefined) {
      await this.manager.destroy(this.containerId).catch(() => undefined);
      this.containerId = undefined;
    }
  }

  private ensureBrowser(): BrowserSession {
    if (this.browserSession !== undefined) return this.browserSession;
    const port = new CdpBrowserPort({
      transport: {
        writeFile: (input) => this.writer.writeFile(input),
        start: (input) => this.processes.start(input),
        write: (sessionId, chars) => this.processes.write(sessionId, chars),
        read: (sessionId, maxBytes) => this.processes.read(sessionId, maxBytes),
        stop: (sessionId) => this.processes.stop(sessionId),
      },
      containerId: () => this.ensure(),
    });
    this.browserSession = new BrowserSession({
      browser: port,
      scope: new TargetScope(this.options.task.targets),
      taskId: this.options.task.id,
      ...(this.audit === undefined ? {} : { audit: this.audit }),
    });
    return this.browserSession;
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

  private async open(): Promise<string> {
    await this.manager.ensureAvailable();
    const sandbox = await this.manager.create({
      taskId: this.options.task.id,
      command: ["sleep", "infinity"],
      ...(this.options.spec.sandbox?.env === undefined
        ? {}
        : { env: this.options.spec.sandbox.env }),
      ...(this.options.spec.sandbox?.resources === undefined
        ? {}
        : { resources: this.options.spec.sandbox.resources }),
      ...(this.options.spec.concurrency === undefined
        ? {}
        : { taskMaxSandboxes: this.options.spec.concurrency.max_sandboxes }),
    });
    await this.manager.start(sandbox.id);
    this.containerId = sandbox.id;
    return sandbox.id;
  }
}

export class AgentTaskExecutor implements TaskExecutor {
  private readonly quota: QuotaManager | undefined;

  constructor(private readonly options: AgentTaskExecutorOptions = {}) {
    this.quota = options.limits === undefined ? undefined : new QuotaManager(options.limits);
  }

  async start(request: TaskExecutionRequest): Promise<TaskExecutionControl> {
    const { task, spec, events, store } = request;
    const runDir = task.runDir;
    const now = this.options.now ?? (() => new Date());
    const control = new AgentControl();
    const reports = await loadReportBook(runDir);
    const flags = await loadFlagBook(runDir);
    const budget = new BudgetTracker(spec?.budget ?? DEFAULT_BUDGET);

    const audit =
      this.options.auditFor?.(request) ??
      (spec?.sandbox?.image === undefined
        ? undefined
        : new AuditLog({
            path: join(runDir, "audit.jsonl"),
          }));
    const shell =
      spec?.sandbox?.image === undefined
        ? undefined
        : new TaskShellSession({
            task,
            spec,
            docker: this.options.docker ?? createDockerPort(),
            ...(audit === undefined ? {} : { audit }),
            ...(this.quota === undefined ? {} : { quota: this.quota }),
          });
    const http = new TaskHttpSession({
      taskId: task.id,
      targets: task.targets,
      runDir,
      ...(audit === undefined ? {} : { audit }),
      now,
    });
    const actionTools = [
      ...createHttpTools(http),
      ...(shell === undefined
        ? []
        : [
            ...createShellTools(shell),
            ...createProcessTools(shell),
            ...(shell.browserEnabled ? createBrowserTools(shell) : []),
          ]),
    ];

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
    const flagTools = createFlagTools(
      new TaskFlagService({
        store: rootStore,
        book: flags,
        runDir,
        taskId: task.id,
        now,
      }),
    );
    const runtimeTools = [...actionTools, ...flagTools];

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
      });
      coordinator = new MultiAgentCoordinator({
        parentStore: rootStore,
        executor: this.withAgentQuota(subagents, task.id, spec),
        maxAgents: spec?.concurrency?.max_agents ?? DEFAULT_MAX_AGENTS,
        signal: control.signal,
        now,
      });
    }

    const extraTools = [
      ...runtimeTools,
      ...(coordinator === undefined ? [] : [createCreateAgentTool(coordinator)]),
    ];
    const agent = createTaskAgent({
      name: task.name,
      chain: rootStore.chain,
      targets: task.targets,
      mode: task.mode,
      model: modelName,
      store: rootStore,
      reports,
      ...(this.options.language === undefined ? {} : { language: this.options.language }),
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
      projection: projectFor(rootStore),
    });

    const result = this.execute(request, loop, reports, flags, shell, http, now);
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
    flags: FlagBook,
    shell: TaskShellSession | undefined,
    http: TaskHttpSession,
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
        await this.persistReports(request, reports, flags, now());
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
      await http.flush();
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
          taskMaxAgents: spec?.concurrency?.max_agents ?? DEFAULT_MAX_AGENTS,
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
    flags: FlagBook,
    generatedAt: Date,
  ): Promise<void> {
    const all = reports.all();
    const allFlags = flags.all();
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
    await writeFlags(runDir, allFlags, { taskId: request.task.id, generatedAt: timestamp });
    const summaryFlags = allFlags.map((flag) => ({ value: flag.value }));
    const summary = buildTaskSummary({
      task: { name: request.task.name, targets: request.task.targets },
      vulnerabilities: all,
      generatedAt: timestamp,
      flags: summaryFlags,
    });
    await writeTaskSummary(runDir, summary.sections, {
      task: { name: request.task.name, targets: request.task.targets },
      generatedAt: timestamp,
      vulnerabilityCount: all.length,
      flags: summaryFlags,
    });
  }
}
