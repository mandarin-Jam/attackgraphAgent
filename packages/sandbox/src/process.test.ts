import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type {
  DockerPort,
  ExecCreateOptions,
  SandboxContainer,
  SandboxContainerInfo,
  SandboxExec,
  SandboxExecStream,
  SandboxInspect,
} from "./docker.js";
import { ShellProcessManager } from "./process.js";

class FakeExec implements SandboxExec {
  readonly stream = new PassThrough();
  exitCode: number | null = 0;
  startOptions: Parameters<SandboxExec["start"]>[0];

  async start(options?: Parameters<SandboxExec["start"]>[0]): Promise<SandboxExecStream> {
    this.startOptions = options;
    return this.stream;
  }

  async inspect(): Promise<{ ExitCode: number | null; Running: boolean }> {
    return { ExitCode: this.exitCode, Running: false };
  }
}

class FakeContainer implements SandboxContainer {
  readonly id = "container-1";
  readonly execInstance = new FakeExec();
  calls: ExecCreateOptions[] = [];

  async start(): Promise<unknown> {
    return undefined;
  }

  async stop(): Promise<unknown> {
    return undefined;
  }

  async remove(): Promise<unknown> {
    return undefined;
  }

  async inspect(): Promise<SandboxInspect> {
    return {
      Id: this.id,
      Name: "/fake",
      State: { Status: "running", Running: true, ExitCode: 0, Pid: 1 },
    };
  }

  async exec(options: ExecCreateOptions): Promise<SandboxExec> {
    this.calls.push(options);
    return this.execInstance;
  }

  async getArchive(): Promise<NodeJS.ReadableStream> {
    throw new Error("not used");
  }

  async putArchive(): Promise<unknown> {
    throw new Error("not used");
  }
}

class FakeDocker implements DockerPort {
  readonly container = new FakeContainer();

  async createContainer(): Promise<SandboxContainer> {
    throw new Error("not used");
  }

  getContainer(): SandboxContainer {
    return this.container;
  }

  async listContainers(): Promise<SandboxContainerInfo[]> {
    return [];
  }

  async ping(): Promise<unknown> {
    return "OK";
  }
}

function setup(): { docker: FakeDocker; manager: ShellProcessManager; exec: FakeExec } {
  const docker = new FakeDocker();
  return {
    docker,
    manager: new ShellProcessManager(docker),
    exec: docker.container.execInstance,
  };
}

describe("ShellProcessManager", () => {
  it("starts a PTY session, reads output, writes stdin, and stops", async () => {
    const { manager, exec } = setup();
    const session = await manager.start({
      containerId: "container-1",
      command: "cat",
      wait: false,
    });
    expect(session.sessionId).toHaveLength(12);
    expect(session.running).toBe(true);

    exec.stream.write("hello\n");
    expect(manager.read(session.sessionId).output).toBe("hello\n");
    expect(manager.read(session.sessionId).output).toBe("");

    const written = manager.write(session.sessionId, "world\n");
    expect(written.written).toBe(6);

    const stopped = await manager.stop(session.sessionId);
    expect(stopped.stopped).toBe(true);
    expect(manager.read(session.sessionId).running).toBe(false);
  });

  it("waits for a short-lived process and returns its output", async () => {
    const { manager, exec } = setup();
    const running = manager.start({
      containerId: "container-1",
      command: "echo done",
      wait: true,
      timeoutMs: 100,
    });
    setTimeout(() => exec.stream.end("done\n"), 5);
    const result = await running;
    expect(result.output).toBe("done\n");
    expect(result.running).toBe(false);
  });

  it("returns while a process is still running after the wait timeout", async () => {
    const { manager } = setup();
    const result = await manager.start({
      containerId: "container-1",
      command: "sleep 100",
      wait: true,
      timeoutMs: 5,
    });
    expect(result.running).toBe(true);
  });

  it("bounds the session output buffer", async () => {
    const { manager, exec } = setup();
    const session = await manager.start({
      containerId: "container-1",
      command: "yes",
      wait: false,
      maxBufferBytes: 4,
    });
    exec.stream.write("abcdefgh");
    const read = manager.read(session.sessionId);
    expect(read.output.length).toBeLessThanOrEqual(4);
    expect(read.truncated).toBe(true);
  });

  it("rejects unknown sessions and empty commands", async () => {
    const { manager } = setup();
    await expect(
      manager.start({ containerId: "container-1", command: "  " }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(manager.stop("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(() => manager.read("missing")).toThrow(/不存在/);
  });
});
