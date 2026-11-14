import { Readable } from "node:stream";
import type Dockerode from "dockerode";
import { describe, expect, it } from "vitest";
import type {
  DockerImageHandle,
  DockerPort,
  SandboxContainer,
  SandboxContainerInfo,
  SandboxInspect,
} from "./docker.js";
import {
  type CreateSandboxOptions,
  MANAGED_LABEL,
  SANDBOX_WORKSPACE_DIR,
  SandboxManager,
  SCOPE_LABEL,
  TASK_LABEL,
} from "./manager.js";
import { QuotaManager } from "./quota.js";
import { parseCpu, parseMemory } from "./resources.js";

function notFound(): Error & { statusCode: number } {
  return Object.assign(new Error("no such container"), { statusCode: 404 });
}

class FakeContainer implements SandboxContainer {
  readonly id: string;
  readonly name: string;
  readonly image: string;
  readonly labels: Record<string, string>;
  readonly hostConfig: Record<string, unknown>;
  readonly createOptions: Dockerode.ContainerCreateOptions;
  running = false;
  removed = false;
  starts = 0;
  stops = 0;

  constructor(id: string, options: Dockerode.ContainerCreateOptions) {
    this.id = id;
    this.name = options.name ?? id;
    this.image = options.Image ?? "";
    this.labels = options.Labels ?? {};
    this.hostConfig = (options.HostConfig ?? {}) as Record<string, unknown>;
    this.createOptions = options;
  }

  async start(): Promise<unknown> {
    if (this.removed) throw notFound();
    this.running = true;
    this.starts += 1;
    return undefined;
  }

  async stop(): Promise<unknown> {
    if (this.removed) throw notFound();
    if (!this.running) {
      throw Object.assign(new Error("container already stopped"), { statusCode: 304 });
    }
    this.running = false;
    this.stops += 1;
    return undefined;
  }

  async remove(): Promise<unknown> {
    if (this.removed) throw notFound();
    this.removed = true;
    this.running = false;
    return undefined;
  }

  async exec(): Promise<never> {
    throw new Error("not implemented in lifecycle tests");
  }

  async getArchive(): Promise<never> {
    throw new Error("not implemented in lifecycle tests");
  }

  async putArchive(): Promise<never> {
    throw new Error("not implemented in lifecycle tests");
  }

  async inspect(): Promise<SandboxInspect> {
    if (this.removed) throw notFound();
    return {
      Id: this.id,
      Name: `/${this.name}`,
      State: {
        Status: this.running ? "running" : "created",
        Running: this.running,
        ExitCode: 0,
        Pid: this.running ? 42 : 0,
      },
      Config: { Image: this.image, Labels: this.labels },
    };
  }

  info(): SandboxContainerInfo {
    return {
      Id: this.id,
      Names: [`/${this.name}`],
      Image: this.image,
      State: this.running ? "running" : "created",
      Labels: this.labels,
    };
  }
}

class FakeDocker implements DockerPort {
  readonly containers = new Map<string, FakeContainer>();
  readonly options: Dockerode.ContainerCreateOptions[] = [];
  readonly pulls: string[] = [];
  pingError: unknown;
  createError: unknown;
  imagePresent = true;
  inspectError: unknown;
  pullError: unknown;
  pullOutput: string[] | undefined;
  private sequence = 0;

  getImage(name: string): DockerImageHandle {
    return {
      inspect: async () => {
        if (this.inspectError !== undefined) throw this.inspectError;
        if (!this.imagePresent) throw notFound();
        return { Id: name };
      },
    };
  }

  async pull(name: string): Promise<NodeJS.ReadableStream> {
    this.pulls.push(name);
    if (this.pullError !== undefined) throw this.pullError;
    return Readable.from(this.pullOutput ?? [`${JSON.stringify({ status: `pulled ${name}` })}\n`]);
  }

  async createContainer(options: Dockerode.ContainerCreateOptions): Promise<SandboxContainer> {
    if (this.createError !== undefined) throw this.createError;
    this.sequence += 1;
    const container = new FakeContainer(`container-${this.sequence}`, options);
    this.containers.set(container.id, container);
    this.options.push(options);
    return container;
  }

  getContainer(id: string): SandboxContainer {
    const container = this.containers.get(id);
    if (container === undefined) throw notFound();
    return container;
  }

  async listContainers(options?: Dockerode.ContainerListOptions): Promise<SandboxContainerInfo[]> {
    const filters = options?.filters;
    const labels =
      filters === undefined || typeof filters === "string" ? [] : (filters.label ?? []);
    return [...this.containers.values()]
      .filter((container) => !container.removed)
      .filter((container) =>
        labels.every((label) => {
          const [key, value] = label.split("=");
          return key === undefined || container.labels[key] === value;
        }),
      )
      .map((container) => container.info());
  }

  async ping(): Promise<unknown> {
    if (this.pingError !== undefined) throw this.pingError;
    return "OK";
  }
}

function setup(options: { timeoutMs?: number } = {}) {
  const docker = new FakeDocker();
  let counter = 0;
  const manager = new SandboxManager({
    docker,
    defaultImage: "attackgraph/pentest:latest",
    randomSuffix: () => `deadbeef${++counter}`,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    ...options,
  });
  return { docker, manager };
}

const baseCreate: CreateSandboxOptions = {
  taskId: "task-1",
  agentId: "agent-a",
};

describe("resource parsing", () => {
  it("parses memory units and rejects invalid values", () => {
    expect(parseMemory("512m")).toBe(512 * 1024 * 1024);
    expect(parseMemory("4g")).toBe(4 * 1024 ** 3);
    expect(parseMemory("1024kb")).toBe(1024 * 1024);
    expect(parseMemory("2097152")).toBe(2097152);
    expect(() => parseMemory("4GiB")).toThrow(/无法解析/);
    expect(() => parseMemory("0g")).toThrow(/无法解析/);
    expect(() => parseMemory("10k")).toThrow(/1 MiB/);
  });

  it("parses fractional CPU shares", () => {
    expect(parseCpu("2")).toBe(2_000_000_000);
    expect(parseCpu("0.5")).toBe(500_000_000);
    expect(() => parseCpu("-1")).toThrow(/无法解析/);
    expect(() => parseCpu("2c")).toThrow(/无法解析/);
  });
});

describe("SandboxManager.create", () => {
  it("applies labels, resources, and security defaults", async () => {
    const { docker, manager } = setup();
    const sandbox = await manager.create({
      ...baseCreate,
      resources: { cpu: "2", memory: "4g" },
      env: { TASK: "1" },
      command: ["sleep", "infinity"],
      workingDir: "/workspace",
      labels: { custom: "yes" },
    });

    expect(sandbox).toEqual({
      id: "container-1",
      name: "attackgraph-task-1-agent-a-deadbeef1",
      taskId: "task-1",
      agentId: "agent-a",
      image: "attackgraph/pentest:latest",
      createdAt: "2026-01-02T03:04:05.000Z",
    });

    const options = docker.options[0];
    expect(options?.Labels).toMatchObject({
      [MANAGED_LABEL]: "true",
      [TASK_LABEL]: "task-1",
      "attackgraph.agent": "agent-a",
      custom: "yes",
    });
    expect(options?.Env).toEqual(["TASK=1"]);
    expect(options?.Cmd).toEqual(["sleep", "infinity"]);
    expect(options?.WorkingDir).toBe("/workspace");
    expect(options?.HostConfig).toMatchObject({
      Memory: 4 * 1024 ** 3,
      NanoCpus: 2_000_000_000,
      PidsLimit: 512,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      NetworkMode: "bridge",
      AutoRemove: false,
    });
  });

  it("uses defaults and per-call overrides", async () => {
    const docker = new FakeDocker();
    const manager = new SandboxManager({
      docker,
      defaultImage: "default:1",
      resources: { cpu: "1", memory: "1g" },
      network: "none",
    });

    await manager.create({ taskId: "t" });
    await manager.create({ taskId: "t", image: "custom:2", network: "bridge" });

    expect(docker.options[0]?.Image).toBe("default:1");
    expect(docker.options[0]?.HostConfig).toMatchObject({ NetworkMode: "none" });
    expect(docker.options[1]?.Image).toBe("custom:2");
    expect(docker.options[1]?.HostConfig).toMatchObject({ NetworkMode: "bridge" });
  });

  it("bind-mounts the task workspace at a fixed container path", async () => {
    const { docker, manager } = setup();
    await manager.create({
      ...baseCreate,
      workingDir: SANDBOX_WORKSPACE_DIR,
      mounts: [
        { source: "/runs/task-1/workspace", target: SANDBOX_WORKSPACE_DIR },
        { source: "/runs/task-1/evidence", target: "/evidence", readOnly: true },
      ],
    });

    expect(docker.options[0]?.WorkingDir).toBe("/workspace");
    expect(docker.options[0]?.HostConfig).toMatchObject({
      Binds: ["/runs/task-1/workspace:/workspace:rw", "/runs/task-1/evidence:/evidence:ro"],
    });
  });

  it("rejects relative or duplicate mounts", async () => {
    const { manager } = setup();
    await expect(
      manager.create({
        ...baseCreate,
        mounts: [{ source: "runs/task-1/workspace", target: SANDBOX_WORKSPACE_DIR }],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      manager.create({
        ...baseCreate,
        mounts: [
          { source: "/a", target: SANDBOX_WORKSPACE_DIR },
          { source: "/b", target: SANDBOX_WORKSPACE_DIR },
        ],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("injects extra hosts for reaching a host-local target", async () => {
    const { docker, manager } = setup();
    await manager.create({
      ...baseCreate,
      extraHosts: ["host.docker.internal:host-gateway", "ctf.local:10.0.0.7"],
    });

    expect(docker.options[0]?.HostConfig).toMatchObject({
      ExtraHosts: ["host.docker.internal:host-gateway", "ctf.local:10.0.0.7"],
    });
  });

  it("rejects malformed extra hosts", async () => {
    const { manager } = setup();
    await expect(manager.create({ ...baseCreate, extraHosts: ["bad host"] })).rejects.toMatchObject(
      { code: "VALIDATION_ERROR" },
    );
  });

  it("applies the SBX-4 network policy and records the allowed scope", async () => {
    const docker = new FakeDocker();
    const manager = new SandboxManager({
      docker,
      defaultImage: "default:1",
      networkPolicy: { mode: "none", allowedTargets: ["example.com", "*.example.org"] },
    });

    await manager.create({ taskId: "t" });

    expect(docker.options[0]?.HostConfig).toMatchObject({ NetworkMode: "none" });
    expect(docker.options[0]?.Labels).toMatchObject({
      [SCOPE_LABEL]: "example.com,*.example.org",
    });
  });

  it("rejects host and container network modes", async () => {
    const docker = new FakeDocker();
    const manager = new SandboxManager({ docker, defaultImage: "default:1" });

    await expect(manager.create({ taskId: "t", network: "host" })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(
      manager.create({
        taskId: "t",
        networkPolicy: { mode: "bridge", allowedTargets: [] },
        network: "container:abc",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(docker.options).toHaveLength(0);
  });

  it("requires an image", async () => {
    const docker = new FakeDocker();
    const manager = new SandboxManager({ docker });
    await expect(manager.create({ taskId: "t" })).rejects.toThrow(/镜像/);
  });

  it("rejects an empty task id", async () => {
    const { manager } = setup();
    await expect(manager.create({ taskId: "  " })).rejects.toThrow(/taskId/);
  });

  it("sanitizes generated container names", async () => {
    const { docker, manager } = setup();
    await manager.create({ taskId: "任务/一 !!", agentId: "a b" });
    expect(docker.options[0]?.name).toMatch(/^attackgraph-task-a-b-/);
  });
});

describe("SandboxManager lifecycle", () => {
  it("starts, stops, and destroys a container", async () => {
    const { docker, manager } = setup();
    const sandbox = await manager.create(baseCreate);
    const container = docker.containers.get(sandbox.id) as FakeContainer;

    await manager.start(sandbox.id);
    expect(container.running).toBe(true);
    expect(manager.list("task-1")).toHaveLength(1);

    await manager.stop(sandbox.id);
    expect(container.running).toBe(false);

    await manager.destroy(sandbox.id);
    expect(container.removed).toBe(true);
    expect(manager.list()).toHaveLength(0);
  });

  it("destroys a running container through stop and remove", async () => {
    const { docker, manager } = setup();
    const sandbox = await manager.create(baseCreate);
    const container = docker.containers.get(sandbox.id) as FakeContainer;
    await manager.start(sandbox.id);

    await manager.destroy(sandbox.id);

    expect(container.stops).toBe(1);
    expect(container.removed).toBe(true);
  });

  it("treats an already stopped container as stopped", async () => {
    const { manager } = setup();
    const sandbox = await manager.create(baseCreate);
    await expect(manager.stop(sandbox.id)).resolves.toBeUndefined();
  });

  it("is idempotent when the container is already gone", async () => {
    const { manager } = setup();
    const sandbox = await manager.create(baseCreate);
    await manager.destroy(sandbox.id);
    await expect(manager.destroy(sandbox.id)).resolves.toBeUndefined();
  });

  it("maps Docker errors to structured errors", async () => {
    const { docker, manager } = setup();
    docker.createError = Object.assign(new Error("port already allocated"), {
      statusCode: 409,
    });
    await expect(manager.create(baseCreate)).rejects.toMatchObject({ code: "CONFLICT" });

    docker.createError = new Error("daemon broke");
    await expect(manager.create(baseCreate)).rejects.toMatchObject({
      code: "SANDBOX_ERROR",
      message: expect.stringContaining("daemon broke"),
    });
  });

  it("wraps daemon connectivity failures", async () => {
    const { docker, manager } = setup();
    docker.pingError = Object.assign(new Error("connect ENOENT /var/run/docker.sock"), {
      code: "ENOENT",
    });
    await expect(manager.ensureAvailable()).rejects.toMatchObject({
      code: "SANDBOX_ERROR",
      message: expect.stringContaining("Docker"),
    });
    await expect(manager.ensureAvailable()).rejects.toThrow(/docker.sock/);
  });

  it("times out a hung Docker call", async () => {
    const docker = new FakeDocker();
    docker.createContainer = (() => new Promise<never>(() => {})) as never;
    const manager = new SandboxManager({ docker, defaultImage: "i", timeoutMs: 10 });

    await expect(manager.create(baseCreate)).rejects.toMatchObject({
      code: "SANDBOX_ERROR",
      message: expect.stringContaining("超时"),
    });
  });
});

describe("SandboxManager cleanup", () => {
  it("lists only containers for the requested task", async () => {
    const { manager } = setup();
    await manager.create({ taskId: "task-1" });
    await manager.create({ taskId: "task-2" });

    expect(manager.list("task-1")).toHaveLength(1);
    expect(manager.list("task-2")).toHaveLength(1);
    expect(manager.list("task-3")).toHaveLength(0);
  });

  it("cleans up every container carrying the task label", async () => {
    const { docker, manager } = setup();
    const first = await manager.create({ taskId: "task-1" });
    const second = await manager.create({ taskId: "task-1", agentId: "b" });
    const other = await manager.create({ taskId: "task-2" });

    const removed = await manager.cleanupTask("task-1");

    expect(removed.sort()).toEqual([first.id, second.id].sort());
    expect((docker.containers.get(first.id) as FakeContainer).removed).toBe(true);
    expect((docker.containers.get(other.id) as FakeContainer).removed).toBe(false);
  });

  it("closes every container the manager created", async () => {
    const { docker, manager } = setup();
    await manager.create({ taskId: "task-1" });
    await manager.create({ taskId: "task-2" });

    const removed = await manager.close();

    expect(removed).toHaveLength(2);
    expect([...docker.containers.values()].every((container) => container.removed)).toBe(true);
    expect(manager.list()).toHaveLength(0);
  });

  it("keeps going when one container cannot be removed", async () => {
    const { docker, manager } = setup();
    const first = await manager.create({ taskId: "task-1" });
    const second = await manager.create({ taskId: "task-1" });
    const container = docker.containers.get(first.id) as FakeContainer;
    container.remove = async () => {
      throw new Error("device busy");
    };

    const removed = await manager.cleanupTask("task-1");

    expect(removed).toEqual([second.id]);
  });
});

describe("SandboxManager quota integration", () => {
  function quotaSetup() {
    const docker = new FakeDocker();
    const quota = new QuotaManager({
      max_concurrent_tasks: 2,
      max_total_agents: 4,
      max_total_sandboxes: 2,
    });
    const manager = new SandboxManager({
      docker,
      defaultImage: "image:1",
      quota,
      taskMaxSandboxes: 1,
    });
    return { docker, quota, manager };
  }

  it("admits containers up to the task and global limits", async () => {
    const { manager } = quotaSetup();
    await manager.create({ taskId: "task-1" });

    await expect(manager.create({ taskId: "task-1" })).rejects.toMatchObject({
      code: "CONFLICT",
    });

    await manager.create({ taskId: "task-2" });
    await expect(manager.create({ taskId: "task-3" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("releases the quota lease when the container is destroyed", async () => {
    const { quota, manager } = quotaSetup();
    const sandbox = await manager.create({ taskId: "task-1" });
    expect(quota.activeSandboxes()).toBe(1);

    await manager.destroy(sandbox.id);

    expect(quota.activeSandboxes()).toBe(0);
    await expect(manager.create({ taskId: "task-1" })).resolves.toBeDefined();
  });

  it("releases the lease when Docker creation fails", async () => {
    const { docker, quota, manager } = quotaSetup();
    docker.createError = new Error("image missing");

    await expect(manager.create({ taskId: "task-1" })).rejects.toMatchObject({
      code: "SANDBOX_ERROR",
    });
    expect(quota.activeSandboxes()).toBe(0);
  });

  it("releases leases on close and cleanup", async () => {
    const { quota, manager } = quotaSetup();
    await manager.create({ taskId: "task-1" });
    await manager.create({ taskId: "task-2" });

    await manager.close();

    expect(quota.activeSandboxes()).toBe(0);
  });
});

describe("sandbox image preflight", () => {
  it("does not pull an image that is already present", async () => {
    const { docker, manager } = setup();
    await manager.ensureImage("attackgraph/pentest:latest");
    expect(docker.pulls).toEqual([]);
  });

  it("pulls a missing image before creating the container", async () => {
    const { docker, manager } = setup();
    docker.imagePresent = false;

    await manager.create(baseCreate);

    expect(docker.pulls).toEqual(["attackgraph/pentest:latest"]);
    expect(docker.options).toHaveLength(1);
  });

  it("aborts creation when the pull stream reports an error", async () => {
    const { docker, manager } = setup();
    docker.imagePresent = false;
    docker.pullOutput = [`${JSON.stringify({ error: "manifest unknown" })}\n`];

    await expect(manager.create(baseCreate)).rejects.toMatchObject({
      code: "SANDBOX_ERROR",
      message: expect.stringContaining("manifest unknown"),
    });
    expect(docker.options).toHaveLength(0);
  });

  it("aborts when inspect fails for a reason other than a missing image", async () => {
    const { docker, manager } = setup();
    docker.inspectError = Object.assign(new Error("daemon busy"), { statusCode: 500 });

    await expect(manager.ensureImage("attackgraph/pentest:latest")).rejects.toMatchObject({
      code: "SANDBOX_ERROR",
    });
    expect(docker.pulls).toEqual([]);
  });
});
