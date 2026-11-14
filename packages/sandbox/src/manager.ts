import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { AttackgraphError, type SandboxResources } from "@attackgraph/shared";
import type Dockerode from "dockerode";
import {
  type DockerPort,
  dockerErrorMessage,
  dockerStatusCode,
  type SandboxContainerInfo,
  type SandboxInspect,
} from "./docker.js";
import type { QuotaLease, QuotaManager } from "./quota.js";
import { type ResourceSpec, resolveResources } from "./resources.js";
import { assertNetworkMode, type NetworkPolicy } from "./scope.js";

/**
 * Fixed mount point for the task workspace. The host backing directory differs
 * per task, but the container path is part of the agent-facing contract.
 */
export const SANDBOX_WORKSPACE_DIR = "/workspace";

export const MANAGED_LABEL = "attackgraph.managed";
export const TASK_LABEL = "attackgraph.task";
export const AGENT_LABEL = "attackgraph.agent";
export const SCOPE_LABEL = "attackgraph.scope";

export interface Sandbox {
  id: string;
  name: string;
  taskId: string;
  agentId?: string;
  image: string;
  createdAt: string;
}

export interface CreateSandboxOptions {
  taskId: string;
  agentId?: string;
  image?: string;
  /** Docker network mode; defaults to the network policy or manager setting. */
  network?: string;
  /** SBX-4 network policy applied to this container. */
  networkPolicy?: NetworkPolicy;
  resources?: ResourceSpec;
  name?: string;
  env?: Record<string, string>;
  /** Docker `--add-host` entries; must be `host:ip` or `host:host-gateway`. */
  extraHosts?: readonly string[];
  labels?: Record<string, string>;
  command?: readonly string[];
  workingDir?: string;
  /** Host paths bind-mounted into the container. */
  mounts?: readonly SandboxMount[];
  /** Per-task sandbox cap; overrides the manager default. */
  taskMaxSandboxes?: number;
}

export interface SandboxMount {
  /** Absolute host path. */
  source: string;
  /** Absolute container path. */
  target: string;
  readOnly?: boolean;
}

export interface SandboxManagerOptions {
  docker: DockerPort;
  defaultImage?: string;
  resources?: ResourceSpec;
  network?: string;
  /** Default SBX-4 network policy; `mode` overrides `network` when set. */
  networkPolicy?: NetworkPolicy;
  pidsLimit?: number;
  /** Default Docker `--add-host` entries for created sandboxes. */
  extraHosts?: readonly string[];
  /** Timeout for each Docker API call (default 30s). */
  timeoutMs?: number;
  /** Timeout for an automatic image pull (default 10 minutes). */
  pullTimeoutMs?: number;
  randomSuffix?: () => string;
  now?: () => Date;
  /** SBX-5 admission control; when set, create/destroy manage leases. */
  quota?: QuotaManager;
  /** Default per-task sandbox cap used with `quota` (default 4). */
  taskMaxSandboxes?: number;
}

export const DEFAULT_PIDS_LIMIT = 512;

export function describeDockerFailure(operation: string, error: unknown): AttackgraphError {
  if (error instanceof AttackgraphError) return error;
  const status = dockerStatusCode(error);
  const message = dockerErrorMessage(error);
  if (status === 404) {
    return new AttackgraphError("NOT_FOUND", `${operation}失败：容器不存在`, {
      operation,
      statusCode: status,
    });
  }
  if (status === 409) {
    return new AttackgraphError("CONFLICT", `${operation}失败：${message}`, {
      operation,
      statusCode: status,
    });
  }
  return new AttackgraphError("SANDBOX_ERROR", `${operation}失败：${message}`, {
    operation,
    ...(status === undefined ? {} : { statusCode: status }),
  });
}

function sanitizeNamePart(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9_.-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_.]+$/, "");
  return cleaned.length === 0 ? "task" : cleaned;
}

const EXTRA_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*:(?:host-gateway|[0-9A-Fa-f:.]+)$/;

/**
 * Consume the Docker pull progress stream. Docker reports pull failures inside
 * the stream (`{"error": ...}`) even when the HTTP request succeeded.
 */
async function drainPullStream(stream: NodeJS.ReadableStream): Promise<void> {
  let pending = "";
  const checkLine = (line: string): void => {
    if (line.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const message = (parsed as { error?: unknown }).error;
    if (typeof message === "string" && message.length > 0) {
      throw new Error(message);
    }
  };

  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    pending += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      checkLine(pending.slice(0, newline).trim());
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
  }
  checkLine(pending.trim());
}

/** Reject malformed `--add-host` entries before they reach the Docker API. */
export function assertExtraHosts(values: readonly string[] | undefined): string[] {
  if (values === undefined) return [];
  return values.map((value) => {
    const trimmed = value.trim();
    if (!EXTRA_HOST_PATTERN.test(trimmed)) {
      throw new AttackgraphError("VALIDATION_ERROR", "无效的 extra_hosts 条目", { value });
    }
    return trimmed;
  });
}

/** Validate bind mounts before building Docker `Binds` entries. */
export function assertMounts(mounts: readonly SandboxMount[] | undefined): string[] {
  if (mounts === undefined) return [];
  const targets = new Set<string>();
  return mounts.map((mount) => {
    const source = mount.source.trim();
    const target = mount.target.trim();
    if (
      !isAbsolute(source) ||
      !isAbsolute(target) ||
      source.includes(":") ||
      target.includes(":") ||
      source.includes("\0") ||
      target.includes("\0")
    ) {
      throw new AttackgraphError("VALIDATION_ERROR", "无效的沙箱挂载", {
        source: mount.source,
        target: mount.target,
      });
    }
    if (targets.has(target)) {
      throw new AttackgraphError("VALIDATION_ERROR", "挂载目标重复", { target });
    }
    targets.add(target);
    return `${source}:${target}:${mount.readOnly === true ? "ro" : "rw"}`;
  });
}

/**
 * SBX-1: Docker container lifecycle with resource limits. The manager only
 * knows a narrow Docker port, so fake-Docker tests cover every transition.
 */
export class SandboxManager {
  private readonly docker: DockerPort;
  private readonly defaultImage: string | undefined;
  private readonly defaults: ResourceSpec;
  private readonly network: string;
  private readonly networkPolicy: NetworkPolicy | undefined;
  private readonly pidsLimit: number;
  private readonly extraHosts: string[];
  private readonly timeoutMs: number;
  private readonly pullTimeoutMs: number;
  private readonly randomSuffix: () => string;
  private readonly now: () => Date;
  private readonly quota: QuotaManager | undefined;
  private readonly taskMaxSandboxes: number;
  private readonly sandboxes = new Map<string, Sandbox>();
  private readonly leases = new Map<string, QuotaLease>();

  constructor(options: SandboxManagerOptions) {
    this.docker = options.docker;
    this.defaultImage = options.defaultImage;
    this.defaults = options.resources ?? {};
    this.network = options.network ?? "bridge";
    this.networkPolicy = options.networkPolicy;
    this.pidsLimit = options.pidsLimit ?? DEFAULT_PIDS_LIMIT;
    this.extraHosts = assertExtraHosts(options.extraHosts);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.pullTimeoutMs = options.pullTimeoutMs ?? 600_000;
    this.randomSuffix = options.randomSuffix ?? (() => randomBytes(4).toString("hex"));
    this.now = options.now ?? (() => new Date());
    this.quota = options.quota;
    this.taskMaxSandboxes = options.taskMaxSandboxes ?? 4;
  }

  /** Verify the Docker daemon is reachable before a task starts. */
  async ensureAvailable(): Promise<void> {
    try {
      await this.withTimeout(this.docker.ping(), "连接 Docker daemon");
    } catch (error) {
      throw describeDockerFailure("连接 Docker daemon", error);
    }
  }

  /**
   * Ensure the sandbox image is present locally, pulling it when missing.
   * A failed pull is an error: there is no host-side fallback execution path.
   */
  async ensureImage(image: string): Promise<void> {
    const name = image.trim();
    if (name.length === 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "镜像名不能为空");
    }
    if (this.docker.getImage === undefined) return;

    try {
      await this.withTimeout(this.docker.getImage(name).inspect(), `检查镜像 ${name}`);
      return;
    } catch (error) {
      if (error instanceof AttackgraphError) throw error;
      if (dockerStatusCode(error) !== 404) {
        throw new AttackgraphError(
          "SANDBOX_ERROR",
          `检查镜像 ${name} 失败：${dockerErrorMessage(error)}`,
          {
            image: name,
            ...(dockerStatusCode(error) === undefined
              ? {}
              : { statusCode: dockerStatusCode(error) }),
          },
        );
      }
    }

    if (this.docker.pull === undefined) {
      throw new AttackgraphError(
        "SANDBOX_ERROR",
        `镜像 ${name} 不存在，且当前 Docker 端口不支持自动拉取`,
        { image: name },
      );
    }
    try {
      const stream = await this.withTimeoutMs(
        this.docker.pull(name),
        `拉取镜像 ${name}`,
        this.pullTimeoutMs,
      );
      await drainPullStream(stream);
    } catch (error) {
      if (error instanceof AttackgraphError) throw error;
      throw new AttackgraphError(
        "SANDBOX_ERROR",
        `拉取镜像 ${name} 失败：${dockerErrorMessage(error)}`,
        {
          image: name,
          ...(dockerStatusCode(error) === undefined ? {} : { statusCode: dockerStatusCode(error) }),
        },
      );
    }
  }

  async create(options: CreateSandboxOptions): Promise<Sandbox> {
    const taskId = options.taskId.trim();
    if (taskId.length === 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "taskId 不能为空");
    }
    const image = options.image ?? this.defaultImage;
    if (image === undefined || image.trim().length === 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "创建沙箱需要镜像");
    }
    // Missing images are pulled here; a failure aborts creation instead of
    // falling back to host execution.
    await this.ensureImage(image);

    const resources = resolveResources({ ...this.defaults, ...options.resources });
    const name = options.name ?? this.generateName(taskId, options.agentId);
    const policy = options.networkPolicy ?? this.networkPolicy;
    if (policy !== undefined) assertNetworkMode(policy.mode);
    const network = assertNetworkMode(options.network ?? policy?.mode ?? this.network);
    const labels: Record<string, string> = {
      [MANAGED_LABEL]: "true",
      [TASK_LABEL]: taskId,
      ...(options.agentId === undefined ? {} : { [AGENT_LABEL]: options.agentId }),
      ...(policy === undefined || policy.allowedTargets.length === 0
        ? {}
        : { [SCOPE_LABEL]: policy.allowedTargets.join(",").slice(0, 4096) }),
      ...options.labels,
    };
    const env = Object.entries(options.env ?? {}).map(([key, value]) => `${key}=${value}`);
    const extraHosts = assertExtraHosts(options.extraHosts ?? this.extraHosts);
    const binds = assertMounts(options.mounts);
    const lease = this.quota?.acquireSandbox(taskId, {
      taskMaxSandboxes: options.taskMaxSandboxes ?? this.taskMaxSandboxes,
      ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
    });

    let container: { id: string };
    try {
      container = await this.withTimeout(
        this.docker.createContainer({
          name,
          Image: image,
          Labels: labels,
          ...(env.length === 0 ? {} : { Env: env }),
          ...(options.command === undefined ? {} : { Cmd: [...options.command] }),
          ...(options.workingDir === undefined ? {} : { WorkingDir: options.workingDir }),
          AttachStdout: false,
          AttachStderr: false,
          Tty: false,
          HostConfig: {
            Memory: resources.memoryBytes,
            NanoCpus: resources.nanoCpus,
            PidsLimit: this.pidsLimit,
            CapDrop: ["ALL"],
            SecurityOpt: ["no-new-privileges:true"],
            NetworkMode: network,
            ...(extraHosts.length === 0 ? {} : { ExtraHosts: extraHosts }),
            ...(binds.length === 0 ? {} : { Binds: binds }),
            AutoRemove: false,
          },
        }),
        "创建容器",
      );
    } catch (error) {
      lease?.release();
      throw describeDockerFailure("创建容器", error);
    }

    const sandbox: Sandbox = {
      id: container.id,
      name,
      taskId,
      ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
      image,
      createdAt: this.now().toISOString(),
    };
    this.sandboxes.set(sandbox.id, sandbox);
    if (lease !== undefined) this.leases.set(sandbox.id, lease);
    return sandbox;
  }

  async start(id: string): Promise<void> {
    try {
      await this.withTimeout(this.docker.getContainer(id).start(), "启动容器");
    } catch (error) {
      throw describeDockerFailure("启动容器", error);
    }
  }

  /** Graceful stop; already-stopped containers are not an error. */
  async stop(id: string, timeoutSeconds = 10): Promise<void> {
    try {
      await this.withTimeout(this.docker.getContainer(id).stop({ t: timeoutSeconds }), "停止容器");
    } catch (error) {
      const status = dockerStatusCode(error);
      if (status === 304 || status === 404) return;
      throw describeDockerFailure("停止容器", error);
    }
  }

  /** Stop (if running) and remove the container with its anonymous volumes. */
  async destroy(id: string): Promise<void> {
    const container = this.docker.getContainer(id);
    let inspect: SandboxInspect | undefined;
    try {
      inspect = await this.withTimeout(container.inspect(), "检查容器");
    } catch (error) {
      if (dockerStatusCode(error) === 404) {
        this.releaseLease(id);
        this.sandboxes.delete(id);
        return;
      }
      throw describeDockerFailure("检查容器", error);
    }

    if (inspect.State.Running) await this.stop(id);
    try {
      await this.withTimeout(container.remove({ force: true, v: true }), "删除容器");
    } catch (error) {
      if (dockerStatusCode(error) !== 404) throw describeDockerFailure("删除容器", error);
    }
    this.releaseLease(id);
    this.sandboxes.delete(id);
  }

  async inspect(id: string): Promise<SandboxInspect> {
    try {
      return await this.withTimeout(this.docker.getContainer(id).inspect(), "检查容器");
    } catch (error) {
      throw describeDockerFailure("检查容器", error);
    }
  }

  /** Containers created by this manager for a task. */
  list(taskId?: string): Sandbox[] {
    const all = [...this.sandboxes.values()];
    return taskId === undefined ? all : all.filter((sandbox) => sandbox.taskId === taskId);
  }

  /** Docker-side view, including containers from earlier processes. */
  async listContainers(taskId: string): Promise<SandboxContainerInfo[]> {
    try {
      return await this.withTimeout(
        this.docker.listContainers({
          all: true,
          filters: { label: [`${TASK_LABEL}=${taskId}`] },
        }),
        "列出容器",
      );
    } catch (error) {
      throw describeDockerFailure("列出容器", error);
    }
  }

  /** Best-effort cleanup of every container carrying the task label. */
  async cleanupTask(taskId: string): Promise<string[]> {
    const containers = await this.listContainers(taskId);
    const removed: string[] = [];
    for (const info of containers) {
      try {
        await this.destroy(info.Id);
        removed.push(info.Id);
      } catch {
        // Cleanup is best effort; a later sweep can retry the container.
      }
    }
    return removed;
  }

  /** Destroy every container this manager created; safe to call on shutdown. */
  async close(): Promise<string[]> {
    const removed: string[] = [];
    for (const id of [...this.sandboxes.keys()]) {
      try {
        await this.destroy(id);
        removed.push(id);
      } catch {
        // Shutdown must not fail on a single container.
      }
    }
    return removed;
  }

  private releaseLease(id: string): void {
    this.leases.get(id)?.release();
    this.leases.delete(id);
  }

  private generateName(taskId: string, agentId?: string): string {
    const parts = ["attackgraph", sanitizeNamePart(taskId)];
    if (agentId !== undefined) parts.push(sanitizeNamePart(agentId));
    parts.push(
      this.randomSuffix()
        .replace(/[^a-zA-Z0-9]/g, "")
        .slice(0, 12) || "sandbox",
    );
    return parts.join("-").slice(0, 128);
  }

  private withTimeout<T>(promise: Promise<T>, operation: string): Promise<T> {
    return this.withTimeoutMs(promise, operation, this.timeoutMs);
  }

  private async withTimeoutMs<T>(
    promise: Promise<T>,
    operation: string,
    timeoutMs: number,
  ): Promise<T> {
    if (timeoutMs <= 0) return promise;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new AttackgraphError("SANDBOX_ERROR", `${operation}超时（${timeoutMs}ms）`, {
            operation,
            timeoutMs,
          }),
        );
      }, timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

/** Default resource spec coming from `task.sandbox.resources`. */
export function resourcesFromConfig(resources: SandboxResources | undefined): ResourceSpec {
  return resources === undefined ? {} : { cpu: resources.cpu, memory: resources.memory };
}

/** `dockerode` option type re-export to keep docker creation in one place. */
export type DockerOptions = Dockerode.DockerOptions;
