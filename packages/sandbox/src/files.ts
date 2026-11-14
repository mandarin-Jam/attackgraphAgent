import { AttackgraphError } from "@attackgraph/shared";
import { type DockerPort, dockerStatusCode } from "./docker.js";
import { describeDockerFailure } from "./manager.js";
import { collectStream } from "./stream.js";
import { createFileArchive, parseTar, selectArchiveFile } from "./tar.js";

export const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;

export interface FileReadRequest {
  containerId: string;
  path: string;
  maxBytes?: number;
}

export interface FileContent {
  path: string;
  size: number;
  content: Buffer;
  truncated: boolean;
}

export interface FileReaderOptions {
  maxBytes?: number;
}

/**
 * SBX-2: read one file out of a sandbox through Docker's archive API. The
 * archive is parsed in memory and bounded by `maxBytes`.
 */
export class FileReader {
  constructor(
    private readonly docker: DockerPort,
    private readonly defaults: FileReaderOptions = {},
  ) {}

  async readFile(request: FileReadRequest): Promise<FileContent> {
    const maxBytes = request.maxBytes ?? this.defaults.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (request.containerId.trim().length === 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "containerId 不能为空");
    }
    if (!request.path.startsWith("/") || request.path.includes("\0")) {
      throw new AttackgraphError("VALIDATION_ERROR", "文件路径必须是以 / 开头的绝对路径", {
        path: request.path,
      });
    }
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "maxBytes 必须为正整数");
    }

    let archive: Buffer;
    try {
      const stream = await this.docker.getContainer(request.containerId).getArchive({
        path: request.path,
      });
      const collected = await collectStream(stream, maxBytes + 65_536);
      if (collected.truncated) {
        throw new AttackgraphError("SANDBOX_ERROR", "文件归档超过读取上限", {
          path: request.path,
          maxBytes,
        });
      }
      archive = collected.buffer;
    } catch (error) {
      if (error instanceof AttackgraphError) throw error;
      if (dockerStatusCode(error) === 404) {
        throw new AttackgraphError("NOT_FOUND", `文件不存在: ${request.path}`, {
          path: request.path,
        });
      }
      throw describeDockerFailure("读取文件", error);
    }

    const entry = selectArchiveFile(parseTar(archive), request.path);
    if (entry === undefined) {
      throw new AttackgraphError("NOT_FOUND", `归档中没有文件: ${request.path}`, {
        path: request.path,
      });
    }
    const truncated = entry.data.length > maxBytes;
    return {
      path: request.path,
      size: entry.data.length,
      content: truncated ? entry.data.subarray(0, maxBytes) : entry.data,
      truncated,
    };
  }

  async readText(request: FileReadRequest): Promise<FileContent & { text: string }> {
    const file = await this.readFile(request);
    return { ...file, text: file.content.toString("utf8") };
  }
}

export interface FileWriteRequest {
  containerId: string;
  path: string;
  content: string;
  encoding?: "utf8" | "base64";
  mode?: number;
  maxBytes?: number;
}

export interface FileWriteResult {
  path: string;
  size: number;
}

/** SBX-7: bounded file writes through Docker's archive API. */
export class FileWriter {
  constructor(
    private readonly docker: DockerPort,
    private readonly defaults: FileReaderOptions = {},
  ) {}

  async writeFile(request: FileWriteRequest): Promise<FileWriteResult> {
    const maxBytes = request.maxBytes ?? this.defaults.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (request.containerId.trim().length === 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "containerId 不能为空");
    }
    if (!request.path.startsWith("/") || request.path.includes("\0")) {
      throw new AttackgraphError("VALIDATION_ERROR", "文件路径必须是以 / 开头的绝对路径", {
        path: request.path,
      });
    }
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "maxBytes 必须为正整数");
    }
    if (
      request.mode !== undefined &&
      (!Number.isInteger(request.mode) || request.mode < 0 || request.mode > 0o777)
    ) {
      throw new AttackgraphError("VALIDATION_ERROR", "mode 必须是 0..0777 的整数");
    }

    let content: Buffer;
    if (request.encoding === "base64") {
      content = Buffer.from(request.content, "base64");
    } else {
      content = Buffer.from(request.content, "utf8");
    }
    if (content.length > maxBytes) {
      throw new AttackgraphError("VALIDATION_ERROR", "写入内容超过上限", {
        path: request.path,
        size: content.length,
        maxBytes,
      });
    }

    const archive = createFileArchive(request.path, content, request.mode ?? 0o644);
    try {
      await this.docker
        .getContainer(request.containerId)
        .putArchive(archive.archive, { path: "/" });
    } catch (error) {
      throw describeDockerFailure("写入文件", error);
    }
    return { path: request.path, size: archive.size };
  }
}
