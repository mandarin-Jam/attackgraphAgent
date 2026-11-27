import type Dockerode from "dockerode";
import { describe, expect, it } from "vitest";
import type { DockerNetworkHandle, DockerPort } from "./docker.js";
import { MANAGED_LABEL, TASK_LABEL } from "./manager.js";
import {
  cleanupManagedNetworks,
  cleanupTaskNetworks,
  createTaskNetwork,
} from "./task-network.js";

type NetworkOptions = Dockerode.NetworkCreateOptions;

class FakeNetworkHandle implements DockerNetworkHandle {
  readonly id = "network-id";
  readonly options: NetworkOptions;
  removed = false;
  inspectError: unknown;

  constructor(options: NetworkOptions) {
    this.options = options;
  }

  async inspect(): Promise<{ Id: string; Name: string }> {
    if (this.inspectError !== undefined) throw this.inspectError;
    return { Id: this.id, Name: this.options.Name ?? this.id };
  }

  async remove(): Promise<unknown> {
    this.removed = true;
    return undefined;
  }
}

class FakeDocker {
  readonly created: FakeNetworkHandle[] = [];
  createError: unknown;

  async createNetwork(options: NetworkOptions): Promise<DockerNetworkHandle> {
    if (this.createError !== undefined) throw this.createError;
    const handle = new FakeNetworkHandle(options);
    this.created.push(handle);
    return handle;
  }
}

class FakeListingDocker {
  readonly networks: Array<{ Id: string; Name: string; Labels?: Record<string, string> }> = [];
  readonly removed: string[] = [];

  async listNetworks(
    options?: Dockerode.NetworkListOptions,
  ): Promise<Array<{ Id: string; Name: string; Labels?: Record<string, string> }>> {
    const filters = options?.filters;
    const labels =
      filters === undefined || typeof filters === "string" ? [] : (filters.label ?? []);
    return this.networks.filter((network) =>
      labels.every((label) => {
        const [key, value] = label.split("=");
        return key === undefined || network.Labels?.[key] === value;
      }),
    );
  }

  getNetwork(id: string): DockerNetworkHandle {
    return {
      id,
      inspect: async () => ({ Id: id, Name: id }),
      remove: async () => {
        this.removed.push(id);
      },
    };
  }
}

function asPort(docker: FakeDocker | FakeListingDocker): DockerPort {
  return docker as unknown as DockerPort;
}

describe("createTaskNetwork", () => {
  it("creates a non-internal bridge with task labels", async () => {
    const docker = new FakeDocker();
    const network = await createTaskNetwork(asPort(docker), "task-1");

    expect(network.name).toMatch(/^attackgraph-task-task-1-[0-9a-f]{8}$/);
    expect(network.inspect).toEqual({ Id: "network-id", Name: network.name });
    const options = docker.created[0]?.options;
    expect(options).toMatchObject({
      Driver: "bridge",
      Internal: false,
      Labels: {
        [MANAGED_LABEL]: "true",
        [TASK_LABEL]: "task-1",
        "attackgraph.role": "task",
      },
    });
  });

  it("sanitizes the task id used in the network name", async () => {
    const docker = new FakeDocker();
    const network = await createTaskNetwork(asPort(docker), "任务/一 !!");
    expect(network.name).toMatch(/^attackgraph-task-task-[0-9a-f]{8}$/);
  });

  it("removes the handle when inspect fails", async () => {
    const docker = new FakeDocker();
    const original = docker.createNetwork.bind(docker);
    docker.createNetwork = async (options) => {
      const handle = (await original(options)) as FakeNetworkHandle;
      handle.inspectError = new Error("inspect failed");
      return handle;
    };

    await expect(createTaskNetwork(asPort(docker), "task-1")).rejects.toMatchObject({
      code: "SANDBOX_ERROR",
      message: expect.stringContaining("inspect failed"),
    });
    expect(docker.created[0]?.removed).toBe(true);
  });

  it("wraps create failures", async () => {
    const docker = new FakeDocker();
    docker.createError = new Error("daemon broke");
    await expect(createTaskNetwork(asPort(docker), "task-1")).rejects.toMatchObject({
      code: "SANDBOX_ERROR",
      message: expect.stringContaining("daemon broke"),
    });
  });

  it("requires docker network support", async () => {
    await expect(createTaskNetwork({} as DockerPort, "task-1")).rejects.toMatchObject({
      code: "SANDBOX_ERROR",
    });
  });

  it("delegates remove to the Docker handle", async () => {
    const docker = new FakeDocker();
    const network = await createTaskNetwork(asPort(docker), "task-1");
    await network.remove();
    expect(docker.created[0]?.removed).toBe(true);
  });
});

describe("cleanupTaskNetworks", () => {
  it("removes only networks carrying the task label", async () => {
    const docker = new FakeListingDocker();
    docker.networks.push(
      { Id: "n1", Name: "task-1-a", Labels: { [TASK_LABEL]: "task-1", [MANAGED_LABEL]: "true" } },
      { Id: "n2", Name: "task-2-a", Labels: { [TASK_LABEL]: "task-2", [MANAGED_LABEL]: "true" } },
    );

    expect(await cleanupTaskNetworks(asPort(docker), "task-1")).toEqual(["n1"]);
    expect(docker.removed).toEqual(["n1"]);
  });

  it("is a no-op when the Docker port cannot list networks", async () => {
    expect(await cleanupTaskNetworks({} as DockerPort, "task-1")).toEqual([]);
  });
});

describe("cleanupManagedNetworks", () => {
  it("removes every managed network", async () => {
    const docker = new FakeListingDocker();
    docker.networks.push(
      { Id: "n1", Name: "task-1-a", Labels: { [MANAGED_LABEL]: "true" } },
      { Id: "n2", Name: "task-2-a", Labels: { [MANAGED_LABEL]: "true" } },
      { Id: "n3", Name: "other", Labels: {} },
    );

    expect(await cleanupManagedNetworks(asPort(docker))).toEqual(["n1", "n2"]);
    expect(docker.removed).toEqual(["n1", "n2"]);
  });
});
