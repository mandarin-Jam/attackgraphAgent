import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type {
  DockerPort,
  ExecCreateOptions,
  SandboxContainer,
  SandboxContainerInfo,
  SandboxExec,
  SandboxInspect,
} from "./docker.js";
import { FileReader, FileWriter } from "./files.js";
import { ShellRunner } from "./shell.js";
import { collectStream, demuxDockerOutput } from "./stream.js";
import { parseTar } from "./tar.js";

function frame(type: number, text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function tarHeader(name: string, size: number, type = "0"): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8);
  header.write("0000000\0", 136, 8);
  header.write("        ", 148, 8);
  header.write(type, 156, 1);
  header.write("ustar\0", 257, 6);
  header.write("00", 263, 2);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return header;
}

function tarWith(name: string, content: string): Buffer {
  const data = Buffer.from(content);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
  return Buffer.concat([tarHeader(name, data.length), data, padding, Buffer.alloc(1024, 0)]);
}

class FakeExec implements SandboxExec {
  startOptions: Parameters<SandboxExec["start"]>[0];
  inspectCalls = 0;

  constructor(
    private readonly output:
      | Buffer
      | ((options?: Parameters<SandboxExec["start"]>[0]) => NodeJS.ReadableStream),
    private readonly exitCode: number | null = 0,
  ) {}

  async start(options?: Parameters<SandboxExec["start"]>[0]): Promise<NodeJS.ReadableStream> {
    this.startOptions = options;
    return typeof this.output === "function" ? this.output(options) : Readable.from([this.output]);
  }

  async inspect(): Promise<{ ExitCode: number | null; Running: boolean }> {
    this.inspectCalls += 1;
    return { ExitCode: this.exitCode, Running: false };
  }
}

class FakeContainer implements SandboxContainer {
  readonly id = "container-1";
  readonly calls: ExecCreateOptions[] = [];
  execOptions: ExecCreateOptions | undefined;
  execFactory: (() => FakeExec) | undefined;
  archive: Buffer | undefined;
  archiveError: unknown;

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
    this.execOptions = options;
    if (this.execFactory === undefined) throw new Error("no exec configured");
    return this.execFactory();
  }

  async getArchive(options: { path: string }): Promise<NodeJS.ReadableStream> {
    this.archivePath = options.path;
    if (this.archiveError !== undefined) throw this.archiveError;
    if (this.archive === undefined) throw new Error("no archive configured");
    return Readable.from([this.archive]);
  }

  async putArchive(archive: Buffer, options: { path: string }): Promise<unknown> {
    this.writtenArchive = archive;
    this.writtenPath = options.path;
    return undefined;
  }

  archivePath: string | undefined;
  writtenArchive: Buffer | undefined;
  writtenPath: string | undefined;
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

function setup() {
  const docker = new FakeDocker();
  return { docker, container: docker.container };
}

describe("demuxDockerOutput", () => {
  it("splits framed stdout and stderr", () => {
    const buffer = Buffer.concat([frame(1, "hello "), frame(2, "oops"), frame(1, "world")]);
    expect(demuxDockerOutput(buffer)).toEqual({ stdout: "hello world", stderr: "oops" });
  });

  it("falls back to stdout for unframed output", () => {
    expect(demuxDockerOutput(Buffer.from("plain text"))).toEqual({
      stdout: "plain text",
      stderr: "",
    });
  });

  it("ignores an incomplete trailing frame", () => {
    const complete = frame(1, "ok");
    const partial = Buffer.from([1, 0, 0, 0, 0, 0, 0, 50, 0x61]);
    expect(demuxDockerOutput(Buffer.concat([complete, partial])).stdout).toBe("ok");
  });
});

describe("collectStream", () => {
  it("caps output and marks it truncated", async () => {
    const stream = Readable.from([Buffer.from("abcdef"), Buffer.from("ghij")]);
    const collected = await collectStream(stream, 6);
    expect(collected.truncated).toBe(true);
    expect(collected.buffer.toString()).toBe("abcdef");
  });

  it("returns the whole stream when under the cap", async () => {
    const stream = Readable.from([Buffer.from("abc"), Buffer.from("def")]);
    const collected = await collectStream(stream, 100);
    expect(collected).toEqual({ buffer: Buffer.from("abcdef"), truncated: false });
  });
});

describe("parseTar", () => {
  it("reads regular file entries", () => {
    const entries = parseTar(tarWith("workspace/out.txt", "hello tar"));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: "workspace/out.txt", type: "0", size: 9 });
    expect(entries[0]?.data.toString()).toBe("hello tar");
  });

  it("rejects a corrupt checksum", () => {
    const archive = tarWith("a.txt", "x");
    archive[0] = 0x7a;
    expect(() => parseTar(archive)).toThrow(/校验失败/);
  });
});

describe("ShellRunner", () => {
  it("runs /bin/sh -lc with workdir and env and returns output", async () => {
    const { docker, container } = setup();
    const exec = new FakeExec(Buffer.concat([frame(1, "done\n"), frame(2, "warn\n")]), 0);
    container.execFactory = () => exec;
    const runner = new ShellRunner(docker);

    const result = await runner.run({
      containerId: "container-1",
      command: "echo done",
      workingDir: "/workspace",
      env: { FOO: "bar" },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("done\n");
    expect(result.stderr).toBe("warn\n");
    expect(result.truncated).toBe(false);
    expect(container.execOptions).toMatchObject({
      Cmd: ["/bin/sh", "-lc", "echo done"],
      WorkingDir: "/workspace",
      Env: ["FOO=bar"],
      Tty: false,
    });
    expect(exec.startOptions).toMatchObject({ hijack: true, stdin: false });
  });

  it("passes through non-zero exit codes", async () => {
    const { docker, container } = setup();
    container.execFactory = () => new FakeExec(frame(1, ""), 2);
    const result = await new ShellRunner(docker).run({
      containerId: "container-1",
      command: "false",
    });
    expect(result.exitCode).toBe(2);
  });

  it("truncates large output", async () => {
    const { docker, container } = setup();
    container.execFactory = () => new FakeExec(Buffer.from("0123456789"));
    const result = await new ShellRunner(docker).run({
      containerId: "container-1",
      command: "yes",
      maxOutputBytes: 4,
    });
    expect(result.truncated).toBe(true);
    expect(result.stdout).toBe("0123");
  });

  it("validates the command, working dir, and timeout", async () => {
    const { docker } = setup();
    const runner = new ShellRunner(docker);
    await expect(runner.run({ containerId: "c", command: "  " })).rejects.toThrow(/命令不能为空/);
    await expect(
      runner.run({ containerId: "c", command: "ls", workingDir: "relative" }),
    ).rejects.toThrow(/绝对路径/);
    await expect(runner.run({ containerId: "c", command: "ls", timeoutMs: 0 })).rejects.toThrow(
      /timeoutMs/,
    );
  });

  it("times out a hung command", async () => {
    const { docker, container } = setup();
    container.execFactory = () =>
      new FakeExec((options) => {
        const stream = new Readable({ read() {} });
        options?.abortSignal?.addEventListener("abort", () => {
          stream.destroy(new Error("command aborted"));
        });
        return stream;
      });
    const runner = new ShellRunner(docker, { timeoutMs: 10 });
    await expect(runner.run({ containerId: "container-1", command: "sleep 100" })).rejects.toThrow(
      /超时/,
    );
  });

  it("maps a missing container to NOT_FOUND", async () => {
    const docker = new FakeDocker();
    docker.getContainer = () => {
      throw Object.assign(new Error("no such container"), { statusCode: 404 });
    };
    await expect(
      new ShellRunner(docker).run({ containerId: "missing", command: "ls" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("FileWriter", () => {
  it("writes a file archive with parent directories", async () => {
    const { docker, container } = setup();
    const writer = new FileWriter(docker);

    const result = await writer.writeFile({
      containerId: "container-1",
      path: "/workspace/exploit/payload.py",
      content: "print('ok')\n",
      mode: 0o755,
    });

    expect(result).toEqual({ path: "/workspace/exploit/payload.py", size: 12 });
    expect(container.writtenPath).toBe("/");
    const entries = parseTar(container.writtenArchive ?? Buffer.alloc(0));
    expect(entries.map((entry) => entry.name)).toEqual([
      "workspace/",
      "workspace/exploit/",
      "workspace/exploit/payload.py",
    ]);
    expect(entries[2]).toMatchObject({ type: "0", size: 12 });
    expect(entries[2]?.data.toString()).toBe("print('ok')\n");
  });

  it("decodes base64 and enforces the size limit", async () => {
    const { docker, container } = setup();
    const writer = new FileWriter(docker);
    const content = Buffer.from([0x00, 0x01, 0xff]).toString("base64");
    await writer.writeFile({
      containerId: "container-1",
      path: "/tmp/raw.bin",
      content,
      encoding: "base64",
    });
    const entries = parseTar(container.writtenArchive ?? Buffer.alloc(0));
    expect(entries.at(-1)?.data).toEqual(Buffer.from([0x00, 0x01, 0xff]));

    await expect(
      writer.writeFile({
        containerId: "container-1",
        path: "/tmp/big.txt",
        content: "12345",
        maxBytes: 4,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("rejects relative and traversal paths", async () => {
    const { docker } = setup();
    const writer = new FileWriter(docker);
    await expect(
      writer.writeFile({ containerId: "c", path: "relative.txt", content: "x" }),
    ).rejects.toThrow(/绝对路径/);
    await expect(
      writer.writeFile({ containerId: "c", path: "/tmp/../etc/passwd", content: "x" }),
    ).rejects.toThrow(/无效/);
  });
});

describe("FileReader", () => {
  it("reads a file out of the archive", async () => {
    const { docker, container } = setup();
    container.archive = tarWith("workspace/out.txt", "hello file");
    const reader = new FileReader(docker);

    const file = await reader.readText({ containerId: "container-1", path: "/workspace/out.txt" });

    expect(file.text).toBe("hello file");
    expect(file.size).toBe(10);
    expect(file.truncated).toBe(false);
    expect(container.archivePath).toBe("/workspace/out.txt");
  });

  it("truncates content above maxBytes", async () => {
    const { docker, container } = setup();
    container.archive = tarWith("out.bin", "0123456789");
    const file = await new FileReader(docker).readFile({
      containerId: "container-1",
      path: "/out.bin",
      maxBytes: 4,
    });

    expect(file.truncated).toBe(true);
    expect(file.content.toString()).toBe("0123");
    expect(file.size).toBe(10);
  });

  it("reports a missing file or container as NOT_FOUND", async () => {
    const { docker, container } = setup();
    container.archive = tarWith("other.txt", "x");
    const reader = new FileReader(docker);
    await expect(reader.readFile({ containerId: "c", path: "/missing.txt" })).rejects.toMatchObject(
      { code: "NOT_FOUND" },
    );

    container.archiveError = Object.assign(new Error("no such file"), { statusCode: 404 });
    await expect(reader.readFile({ containerId: "c", path: "/missing.txt" })).rejects.toMatchObject(
      { code: "NOT_FOUND" },
    );
  });

  it("requires an absolute path", async () => {
    const { docker } = setup();
    await expect(
      new FileReader(docker).readFile({ containerId: "c", path: "relative.txt" }),
    ).rejects.toThrow(/绝对路径/);
  });
});
