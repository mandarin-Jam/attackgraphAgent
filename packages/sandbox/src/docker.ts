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

/** Subset of `docker network inspect` used for the egress network. */
export interface DockerNetworkInspect {
  Id: string;
  Name: string;
  IPAM?: {
    Config?: Array<{ Subnet?: string; Gateway?: string }>;
  };
}

/** Narrow network surface used by the per-task egress network. */
export interface DockerNetworkHandle {
  id: string;
  inspect(): Promise<DockerNetworkInspect>;
  remove(): Promise<unknown>;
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
  /** Optional: required only when a task uses the egress proxy. */
  createNetwork?(options: Dockerode.NetworkCreateOptions): Promise<DockerNetworkHandle>;
  /** Optional image lookup used to auto-pull a missing sandbox image. */
  getImage?(name: string): DockerImageHandle;
  /** Optional pull used when `getImage` reports a missing image. */
  pull?(name: string): Promise<NodeJS.ReadableStream>;
}

/** Create the real Docker client; kept behind a port for fake-model tests. */
export function createDockerPort(options?: Dockerode.DockerOptions): DockerPort {
  return new Dockerode(options) as unknown as DockerPort;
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
