import Dockerode from "dockerode";

/** Subset of `docker inspect` used by the sandbox lifecycle. */
export interface SandboxInspect {
  Id: string;
  Name: string;
  State: {
    Status: string;
    Running: boolean;
    ExitCode: number;
    Pid: number;
    StartedAt?: string;
    FinishedAt?: string;
  };
  Config?: {
    Image?: string;
    Labels?: Record<string, string>;
  };
}

/** Subset of `docker ps` used for task cleanup. */
export interface SandboxContainerInfo {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Labels: Record<string, string>;
}

/** Exec stream returns stdout/stderr; hijacked PTY streams also accept stdin. */
export interface SandboxExecStream extends NodeJS.ReadableStream {
  write?: (chunk: string | Uint8Array) => boolean;
  end?: () => void;
  destroy?: (error?: Error) => void;
}

/** Narrow exec surface used by the shell and process tools. */
export interface SandboxExec {
  start(options?: {
    hijack?: boolean;
    stdin?: boolean;
    abortSignal?: AbortSignal;
  }): Promise<SandboxExecStream>;
  inspect(): Promise<{ ExitCode: number | null; Running: boolean }>;
}

export interface ExecCreateOptions {
  AttachStdout?: boolean;
  AttachStderr?: boolean;
  Tty?: boolean;
  Cmd?: string[];
  Env?: string[];
  WorkingDir?: string;
  User?: string;
  abortSignal?: AbortSignal;
}

/** Narrow container surface so lifecycle logic is testable without Docker. */
export interface SandboxContainer {
  id: string;
  start(options?: { detachKeys?: string }): Promise<unknown>;
  stop(options?: { t?: number; signal?: string }): Promise<unknown>;
  remove(options?: { force?: boolean; v?: boolean; link?: boolean }): Promise<unknown>;
  inspect(): Promise<SandboxInspect>;
  exec(options: ExecCreateOptions): Promise<SandboxExec>;
  getArchive(options: { path: string }): Promise<NodeJS.ReadableStream>;
  putArchive(archive: Buffer, options: { path: string }): Promise<unknown>;
}

/** Subset of `docker network inspect` used for per-task networks. */
export interface DockerNetworkInspect {
  Id: string;
  Name: string;
  IPAM?: {
    Config?: Array<{ Subnet?: string; Gateway?: string }>;
  };
}

/** Narrow network surface used by the per-task network. */
export interface DockerNetworkHandle {
  id: string;
  inspect(): Promise<DockerNetworkInspect>;
  remove(): Promise<unknown>;
}

/** Subset of `docker network ls` used by the resource reaper. */
export interface DockerNetworkInfo {
  Id: string;
  Name: string;
  Labels?: Record<string, string>;
}

/** Narrow image surface used to verify a sandbox image exists. */
export interface DockerImageHandle {
  inspect(): Promise<unknown>;
}

/** Narrow Docker surface used by `SandboxManager`. */
export interface DockerPort {
  createContainer(options: Dockerode.ContainerCreateOptions): Promise<SandboxContainer>;
  getContainer(id: string): SandboxContainer;
  listContainers(options?: Dockerode.ContainerListOptions): Promise<SandboxContainerInfo[]>;
  ping(): Promise<unknown>;
  /** Optional: required when a task creates its own network. */
  createNetwork?(options: Dockerode.NetworkCreateOptions): Promise<DockerNetworkHandle>;
  /** Optional: used by the startup reaper to find managed networks. */
  listNetworks?(options?: Dockerode.NetworkListOptions): Promise<DockerNetworkInfo[]>;
  /** Optional: used by the startup reaper to remove managed networks. */
  getNetwork?(id: string): DockerNetworkHandle;
  /** Optional image lookup used to auto-pull a missing sandbox image. */
  getImage?(name: string): DockerImageHandle;
  /** Optional pull used when `getImage` reports a missing image. */
  pull?(name: string): Promise<NodeJS.ReadableStream>;
}

/** Default endpoint when neither `DOCKER_HOST` nor explicit options are set. */
export function defaultDockerSocket(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Dockerode.DockerOptions {
  if (platform === "win32") return { socketPath: "//./pipe/docker_engine" };
  return { socketPath: env.DOCKER_SOCKET ?? "/var/run/docker.sock" };
}

/** Create the real Docker client; kept behind a port for fake-model tests. */
export function createDockerPort(options?: Dockerode.DockerOptions): DockerPort {
  if (options !== undefined) return new Dockerode(options) as unknown as DockerPort;
  // dockerode honours DOCKER_HOST itself; only infer a socket when unset.
  if (process.env.DOCKER_HOST !== undefined && process.env.DOCKER_HOST.length > 0) {
    return new Dockerode() as unknown as DockerPort;
  }
  return new Dockerode(defaultDockerSocket()) as unknown as DockerPort;
}

export interface DockerErrorLike {
  statusCode?: number;
  reason?: string;
  message?: string;
}

export function dockerStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as DockerErrorLike;
  return typeof candidate.statusCode === "number" ? candidate.statusCode : undefined;
}

export function dockerErrorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const candidate = error as DockerErrorLike;
    if (typeof candidate.reason === "string" && candidate.reason.length > 0) {
      return candidate.reason;
    }
    if (typeof candidate.message === "string" && candidate.message.length > 0) {
      return candidate.message;
    }
  }
  return String(error);
}
