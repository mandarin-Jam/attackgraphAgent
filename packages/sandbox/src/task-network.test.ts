import type Dockerode from "dockerode";
import { describe, expect, it } from "vitest";
import type { DockerNetworkHandle, DockerPort } from "./docker.js";
import { MANAGED_LABEL, TASK_LABEL } from "./manager.js";
import { createTaskNetwork } from "./task-network.js";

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

function asPort(docker: FakeDocker): DockerPort {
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
