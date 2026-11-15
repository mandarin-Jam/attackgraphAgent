import { randomBytes } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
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
  createBrokerTools,
  createCommunicationTool,
  createCreateAgentTool,
  createHttpTools,
  createMessageDeliveryFilter,
  createModelProvider,
  createNetworkTools,
  createProcessTools,
  createShellTools,
  createTaskAgent,
  LoopSubAgentExecutor,
  MultiAgentCoordinator,
  type NetworkToolPort,
  type PortScanResult,
  type ProcessStartInput,
  type ProcessToolPort,
  parseModelRef,
  SdkAgentRunner,
  type ShellToolPort,
  SingleAgentLoop,
  type SkillCatalog,
  SkillRegistry,
  type SubAgentExecutor,
  type TcpRequestResult,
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
  AuditLog,
  type BrokerManifest,
  createDockerPort,
  createTaskEgressNetwork,
  type DockerPort,
  type EgressProxy,
  FileReader,
  FileWriter,
  HTTP_CLIENT_SCRIPT,
  NET_CLIENT_SCRIPT,
  networkPolicyFor,
  type ProcessExecResult,
  type ProcessReadResult,
  type ProcessStopResult,
  type ProcessWriteResult,
  parseBrokerManifest,
  QuotaManager,
  SANDBOX_WORKSPACE_DIR,
  SandboxManager,
  ShellProcessManager,
  ShellRunner,
  startEgressProxy,
  TargetScope,
  type TaskEgressNetwork,
  TOOL_BROKER_CONTAINER_PATH,
  TOOL_BROKER_SCRIPT,
  TOOL_BROKER_TOOLS_CONTAINER_PATH,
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
  type HttpTransportRequest,
  type HttpTransportResponse,
  TaskHttpSession,
} from "./http-session.js";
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
  /** Audit sink; defaults to `runs/<task>/audit.jsonl` when a sandbox is used. */
  auditFor?: (request: TaskExecutionRequest) => AuditLog | undefined;
  language?: string;
  now?: () => Date;
  /** Global agent/sandbox ceilings (SVC-5, SBX-5). */
  limits?: GlobalLimits;
  /**
   * Toolset image used when a task omits `sandbox.image`. Setting this makes
   * all action tools run in the container instead of the host process.
   */
  toolsetImage?: string;
  /** Repo skill catalog; defaults to `packages/agent/skills`. */
  skills?: SkillCatalog;
}

const HTTP_CLIENT_CONTAINER_PATH = "/opt/attackgraph-http-client.mjs";
const NET_CLIENT_CONTAINER_PATH = "/opt/attackgraph-net-client.mjs";
const TASK_SUPPORT_DIR = ".attackgraph";

function proxyEnv(proxy: EgressProxy): Record<string, string> {
  return {
    HTTP_PROXY: proxy.url,
    HTTPS_PROXY: proxy.url,
    ALL_PROXY: proxy.socksUrl,
    SOCKS5_PROXY: proxy.socksUrl,
    http_proxy: proxy.url,
    https_proxy: proxy.url,
    all_proxy: proxy.socksUrl,
    socks5_proxy: proxy.socksUrl,
    NO_PROXY: "",
    no_proxy: "",
  };
}

function socksProxyConfig(proxy: EgressProxy): Record<string, unknown> {
  return {
    host: proxy.socksHost,
    port: proxy.socksPort,
    username: proxy.socksUsername,
    password: proxy.socksPassword,
  };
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
      http: shell !== undefined,
      shell: shell !== undefined,
      files: shell !== undefined,
      processes: shell !== undefined,
      network: shell !== undefined,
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
class TaskShellSession implements ShellToolPort, ProcessToolPort, NetworkToolPort {
  private readonly manager: SandboxManager;
  private readonly runner: ShellRunner;
  private readonly files: FileReader;
  private readonly writer: FileWriter;
  private readonly processes: ShellProcessManager;
  private readonly audit: AuditLog | undefined;
  private containerId: string | undefined;
  private opening: Promise<string> | undefined;
  private egress: { proxy: EgressProxy; network: TaskEgressNetwork } | undefined;
  private manifest: BrokerManifest | undefined;
  private preparing: Promise<BrokerManifest> | undefined;

  constructor(
    private readonly options: {
      task: TaskRecord;
      spec?: TaskSpec;
      image: string;
      docker: DockerPort;
      audit?: AuditLog;
      quota?: QuotaManager;
    },
  ) {
    this.manager = new SandboxManager({
      docker: options.docker,
      defaultImage: options.image,
      ...(options.spec?.sandbox?.resources === undefined
        ? {}
        : { resources: options.spec.sandbox.resources }),
      networkPolicy: networkPolicyFor(new TargetScope(options.task.targets), "bridge"),
      ...(options.spec?.sandbox?.extra_hosts === undefined
        ? {}
        : { extraHosts: options.spec.sandbox.extra_hosts }),
      ...(options.quota === undefined ? {} : { quota: options.quota }),
    });
    this.runner = new ShellRunner(options.docker);
    this.files = new FileReader(options.docker);
    this.writer = new FileWriter(options.docker);
    this.processes = new ShellProcessManager(options.docker);
    this.audit = options.audit;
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
      workingDir: input.workingDir ?? SANDBOX_WORKSPACE_DIR,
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
    return this.processes.start({
      ...input,
      containerId,
      workingDir: input.workingDir ?? SANDBOX_WORKSPACE_DIR,
    });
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

  /**
   * Run one HTTP request inside the sandbox. The helper talks only to the
   * task egress proxy; the host process never opens the target connection.
   */
  async httpRequest(input: HttpTransportRequest): Promise<HttpTransportResponse> {
    const proxy = await this.ensureProxy();
    const payload = await this.runHelper<{
      status?: number;
      statusText?: string;
      headers?: Array<[string, string]>;
      bodyBase64?: string;
      truncated?: boolean;
    }>({
      scriptPath: HTTP_CLIENT_CONTAINER_PATH,
      scriptInput: {
        url: input.url,
        method: input.method,
        headers: input.headers,
        ...(input.body === undefined
          ? {}
          : { bodyBase64: Buffer.from(input.body, "utf8").toString("base64") }),
        proxy: {
          host: proxy.host,
          port: proxy.port,
          authorization: proxy.authorization,
        },
        timeoutMs: input.timeoutMs,
        maxBytes: input.maxBytes,
      },
      timeoutMs: Math.min(600_000, input.timeoutMs + 5_000),
      outputLimitBytes: Math.min(32 * 1024 * 1024, Math.ceil((input.maxBytes * 4) / 3) + 65_536),
    });
    const headers = new Headers();
    for (const [name, value] of payload.headers ?? []) {
      headers.append(name, value);
    }
    return {
      status: payload.status ?? 0,
      statusText: payload.statusText ?? "",
      headers,
      body: Buffer.from(payload.bodyBase64 ?? "", "base64").toString("utf8"),
      truncated: payload.truncated === true,
    };
  }

  /** Connect-scan allowed ports through the task SOCKS5 proxy. */
  async scan(input: {
    host: string;
    ports: number[];
    timeoutMs?: number;
    concurrency?: number;
  }): Promise<PortScanResult> {
    const proxy = await this.ensureProxy();
    await this.audit?.record({
      ts: new Date().toISOString(),
      taskId: this.options.task.id,
      action: "network.scan",
      target: input.host,
      outcome: "allowed",
      detail: {
        ports: input.ports.length,
        timeoutMs: input.timeoutMs ?? 3_000,
        concurrency: input.concurrency ?? 32,
      },
    });
    const timeoutMs = input.timeoutMs ?? 3_000;
    const concurrency = input.concurrency ?? 32;
    return this.runHelper<PortScanResult>({
      scriptPath: NET_CLIENT_CONTAINER_PATH,
      scriptInput: {
        action: "scan",
        target: { host: input.host },
        ports: input.ports,
        timeoutMs,
        concurrency,
        proxy: socksProxyConfig(proxy),
      },
      timeoutMs: Math.min(
        600_000,
        Math.ceil(input.ports.length / concurrency) * timeoutMs + 15_000,
      ),
      outputLimitBytes: 4 * 1024 * 1024,
    });
  }

  /** Exchange raw bytes with an allowed TCP service through SOCKS5. */
  async exchange(input: {
    host: string;
    port: number;
    payloadBase64?: string;
    idleTimeoutMs?: number;
    timeoutMs?: number;
    maxBytes?: number;
  }): Promise<TcpRequestResult> {
    const proxy = await this.ensureProxy();
    await this.audit?.record({
      ts: new Date().toISOString(),
      taskId: this.options.task.id,
      action: "network.tcp",
      target: `${input.host}:${input.port}`,
      outcome: "allowed",
      detail: {
        bytes: input.payloadBase64 === undefined ? 0 : input.payloadBase64.length,
        maxBytes: input.maxBytes ?? 65_536,
      },
    });
    return this.runHelper<TcpRequestResult>({
      scriptPath: NET_CLIENT_CONTAINER_PATH,
      scriptInput: {
        action: "exchange",
        target: { host: input.host, port: input.port },
        ...(input.payloadBase64 === undefined ? {} : { payloadBase64: input.payloadBase64 }),
        idleTimeoutMs: input.idleTimeoutMs ?? 3_000,
        timeoutMs: input.timeoutMs ?? 5_000,
        maxBytes: input.maxBytes ?? 65_536,
        proxy: socksProxyConfig(proxy),
      },
      timeoutMs: Math.min(
        600_000,
        (input.timeoutMs ?? 5_000) + (input.idleTimeoutMs ?? 3_000) + 10_000,
      ),
      outputLimitBytes: Math.min(
        8 * 1024 * 1024,
        Math.ceil(((input.maxBytes ?? 65_536) * 4) / 3) + 65_536,
      ),
    });
  }

  private async ensureProxy(): Promise<EgressProxy> {
    await this.ensure();
    const proxy = this.egress?.proxy;
    if (proxy === undefined) {
      throw new Error("sandbox egress proxy is not running");
    }
    return proxy;
  }

  /**
   * Write a JSON request into the container, run a mounted Node helper, and
   * read its JSON result. Temp files live in /tmp and are always removed.
   */
  private async runHelper<T extends object>(options: {
    scriptPath: string;
    scriptInput: unknown;
    timeoutMs: number;
    outputLimitBytes: number;
  }): Promise<T> {
    const containerId = await this.ensure();
    const id = randomBytes(8).toString("hex");
    const requestPath = `/tmp/attackgraph-helper-${id}.json`;
    const responsePath = `/tmp/attackgraph-helper-${id}.out`;
    await this.writer.writeFile({
      containerId,
      path: requestPath,
      content: JSON.stringify(options.scriptInput),
      maxBytes: 16 * 1024 * 1024,
    });
    let payload: T;
    let helper: { exitCode: number; stderr: string } | undefined;
    try {
      helper = await this.runner.run({
        containerId,
        command: `node ${options.scriptPath} ${requestPath} ${responsePath}`,
        workingDir: SANDBOX_WORKSPACE_DIR,
        timeoutMs: options.timeoutMs,
      });
      let outputText: string;
      try {
        const output = await this.files.readText({
          containerId,
          path: responsePath,
          maxBytes: options.outputLimitBytes,
        });
        outputText = output.text;
      } catch (error) {
        if (helper.exitCode !== 0) {
          throw new Error(helper.stderr.trim() || `helper exited with ${helper.exitCode}`);
        }
        throw error;
      }
      payload = JSON.parse(outputText) as T;
      const helperError = (payload as { error?: string }).error;
      if (helper.exitCode !== 0 || helperError !== undefined) {
        throw new Error(
          helperError ?? helper.stderr.trim() ?? `helper exited with ${helper.exitCode}`,
        );
      }
      return payload;
    } finally {
      await this.runner
        .run({
          containerId,
          command: `rm -f ${requestPath} ${responsePath}`,
          workingDir: SANDBOX_WORKSPACE_DIR,
          timeoutMs: 5_000,
        })
        .catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    await this.processes.closeAll();
    if (this.containerId !== undefined) {
      await this.manager.destroy(this.containerId).catch(() => undefined);
      this.containerId = undefined;
    }
    if (this.egress !== undefined) {
      const { proxy, network } = this.egress;
      this.egress = undefined;
      await proxy.close().catch(() => undefined);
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

  /** Start the sandbox and fetch the container-declared tool manifest. */
  async prepare(): Promise<BrokerManifest> {
    if (this.manifest !== undefined) return this.manifest;
    if (this.preparing !== undefined) return this.preparing;
    this.preparing = this.loadManifest().catch((error: unknown) => {
      this.preparing = undefined;
      throw error;
    });
    return this.preparing;
  }

  private async loadManifest(): Promise<BrokerManifest> {
    const containerId = await this.ensure();
    const result = await this.runner.run({
      containerId,
      command: `node ${TOOL_BROKER_CONTAINER_PATH} manifest`,
      workingDir: SANDBOX_WORKSPACE_DIR,
      // MCP servers are initialized during manifest discovery; allow for
      // per-server startup on top of the helper's own timeouts.
      timeoutMs: 30_000,
    });
    if (result.exitCode !== 0) {
      throw new AttackgraphError("SANDBOX_ERROR", "读取容器工具 manifest 失败", {
        exitCode: result.exitCode,
        stderr: result.stderr.slice(0, 1000),
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch (error) {
      throw new AttackgraphError("SANDBOX_ERROR", "容器工具 manifest 不是有效 JSON", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    this.manifest = parseBrokerManifest(parsed);
    return this.manifest;
  }

  /**
   * Execute a tool declared by the container manifest through the broker.
   * Declared tools run their command directly; MCP tools are namespaced and
   * forwarded to the owning container-local MCP server.
   */
  async callBrokerTool(name: string, input: unknown): Promise<unknown> {
    const manifest = await this.prepare();
    const descriptor = manifest.tools.find((entry) => entry.name === name);
    const mcpTool =
      descriptor === undefined ? manifest.mcpTools.find((entry) => entry.name === name) : undefined;
    if (descriptor === undefined && mcpTool === undefined) {
      throw new AttackgraphError("VALIDATION_ERROR", `镜像未声明工具: ${name}`);
    }
    await this.audit?.record({
      ts: new Date().toISOString(),
      taskId: this.options.task.id,
      action: "tool.call",
      target: name,
      outcome: "allowed",
    });
    const timeoutMs = descriptor?.timeoutMs ?? mcpTool?.timeoutMs ?? 120_000;
    let scriptInput: Record<string, unknown>;
    if (descriptor !== undefined) {
      scriptInput = { action: "call", tool: name, input };
    } else if (mcpTool !== undefined) {
      scriptInput = { action: "mcp_call", server: mcpTool.server, tool: mcpTool.tool, input };
    } else {
      throw new AttackgraphError("VALIDATION_ERROR", `镜像未声明工具: ${name}`);
    }
    return this.runHelper<Record<string, unknown>>({
      scriptPath: TOOL_BROKER_CONTAINER_PATH,
      scriptInput,
      timeoutMs: Math.min(600_000, timeoutMs + 5_000),
      outputLimitBytes: 8 * 1024 * 1024,
    });
  }

  private async open(): Promise<string> {
    await this.manager.ensureAvailable();
    // The host directory is task-specific; the container path never changes.
    const workspaceDir = join(this.options.task.runDir, TASK_RUN_DIRS.workspace);
    await mkdir(workspaceDir, { recursive: true });
    const supportDir = join(this.options.task.runDir, TASK_SUPPORT_DIR);
    await mkdir(supportDir, { recursive: true });
    const httpClientPath = join(supportDir, "http-client.mjs");
    await writeFile(httpClientPath, HTTP_CLIENT_SCRIPT, { encoding: "utf8", mode: 0o644 });
    const netClientPath = join(supportDir, "net-client.mjs");
    await writeFile(netClientPath, NET_CLIENT_SCRIPT, { encoding: "utf8", mode: 0o644 });
    const brokerPath = join(supportDir, "tool-broker.mjs");
    await writeFile(brokerPath, TOOL_BROKER_SCRIPT, { encoding: "utf8", mode: 0o644 });
    const toolsManifestPath = join(supportDir, "tools.json");
    let toolsManifest = false;
    try {
      await access(toolsManifestPath);
      toolsManifest = true;
    } catch {
      // Images may instead bake /opt/attackgraph/tools.json into the image.
    }

    let network: TaskEgressNetwork | undefined;
    let proxy: EgressProxy | undefined;
    let sandboxId: string | undefined;
    try {
      network = await createTaskEgressNetwork(this.options.docker, this.options.task.id);
      proxy = await startEgressProxy({
        taskId: this.options.task.id,
        targets: this.options.task.targets,
        bindHost: network.gateway,
        ...(this.audit === undefined ? {} : { audit: this.audit }),
      });
      const sandbox = await this.manager.create({
        taskId: this.options.task.id,
        command: ["sleep", "infinity"],
        workingDir: SANDBOX_WORKSPACE_DIR,
        network: network.name,
        mounts: [
          { source: workspaceDir, target: SANDBOX_WORKSPACE_DIR },
          { source: httpClientPath, target: HTTP_CLIENT_CONTAINER_PATH, readOnly: true },
          { source: netClientPath, target: NET_CLIENT_CONTAINER_PATH, readOnly: true },
          { source: brokerPath, target: TOOL_BROKER_CONTAINER_PATH, readOnly: true },
          ...(toolsManifest
            ? [
                {
                  source: toolsManifestPath,
                  target: TOOL_BROKER_TOOLS_CONTAINER_PATH,
                  readOnly: true,
                },
              ]
            : []),
        ],
        env: { ...this.options.spec?.sandbox?.env, ...proxyEnv(proxy) },
        ...(this.options.spec?.sandbox?.resources === undefined
          ? {}
          : { resources: this.options.spec.sandbox.resources }),
        ...(this.options.spec?.concurrency === undefined
          ? {}
          : { taskMaxSandboxes: this.options.spec.concurrency.max_sandboxes }),
      });
      sandboxId = sandbox.id;
      await this.manager.start(sandbox.id);
      // Fail on first sandbox use if the image cannot run the helpers or
      // write the fixed workspace. There is no host-side fallback path.
      const probe = await this.runner.run({
        containerId: sandbox.id,
        command: `node --version && test -r ${HTTP_CLIENT_CONTAINER_PATH} && test -r ${NET_CLIENT_CONTAINER_PATH} && test -r ${TOOL_BROKER_CONTAINER_PATH} && test -w ${SANDBOX_WORKSPACE_DIR}`,
        workingDir: SANDBOX_WORKSPACE_DIR,
        timeoutMs: 10_000,
      });
      if (probe.exitCode !== 0) {
        throw new AttackgraphError(
          "SANDBOX_ERROR",
          "工具集镜像预检失败：需要 node，且 helper 与 /workspace 必须可用",
          {
            exitCode: probe.exitCode,
            stderr: probe.stderr.slice(0, 1000),
          },
        );
      }
      this.egress = { proxy, network };
      this.containerId = sandbox.id;
      return sandbox.id;
    } catch (error) {
      if (sandboxId !== undefined) await this.manager.destroy(sandboxId).catch(() => undefined);
      await proxy?.close().catch(() => undefined);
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
    this.skills = options.skills ?? new SkillRegistry();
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
    const audit =
      this.options.auditFor?.(request) ??
      (sandboxImage === undefined
        ? undefined
        : new AuditLog({
            path: join(runDir, "audit.jsonl"),
          }));
    const shell =
      sandboxImage === undefined
        ? undefined
        : new TaskShellSession({
            task,
            ...(spec === undefined ? {} : { spec }),
            image: sandboxImage,
            docker: this.options.docker ?? createDockerPort(),
            ...(audit === undefined ? {} : { audit }),
            ...(this.quota === undefined ? {} : { quota: this.quota }),
          });
    // No sandbox image means no action tools at all: host-side HTTP execution
    // was removed so every network path stays inside the task sandbox.
    const http =
      shell === undefined
        ? undefined
        : new TaskHttpSession({
            taskId: task.id,
            targets: task.targets,
            runDir,
            ...(audit === undefined ? {} : { audit }),
            transport: (input) => shell.httpRequest(input),
            now,
          });
    const builtinActionTools =
      shell === undefined || http === undefined
        ? []
        : [
            ...createHttpTools(http),
            ...createShellTools(shell),
            ...createProcessTools(shell),
            ...createNetworkTools(shell),
          ];
    // The image declares extra typed tools through the container Tool Broker.
    // A manifest/transport failure aborts task start instead of degrading.
    const brokerManifest = shell === undefined ? undefined : await shell.prepare();
    const actionTools =
      shell === undefined || brokerManifest === undefined
        ? builtinActionTools
        : [
            ...builtinActionTools,
            ...createBrokerTools(shell, [...brokerManifest.tools, ...brokerManifest.mcpTools], {
              reservedNames: [
                ...builtinActionTools.map((entry) => entry.name),
                "graph_add",
                "graph_update",
                "graph_summary",
                "graph_link",
                "graph_observe",
                "graph_status",
                "create_vulnerability_report",
                "list_vulnerability_reports",
                "get_vulnerability_report",
                "create_agent",
                "communicate",
              ],
            }),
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

    const result = this.execute(request, loop, reports, shell, http, now);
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
    http: TaskHttpSession | undefined,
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
      await http?.flush();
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
