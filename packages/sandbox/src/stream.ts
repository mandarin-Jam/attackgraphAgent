export interface CollectedOutput {
  buffer: Buffer;
  truncated: boolean;
}

/**
 * Bound an exec/archive stream in memory. When the cap is reached the stream
 * is destroyed and the caller receives the truncated prefix.
 */
export function collectStream(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
): Promise<CollectedOutput> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
    };
    const finish = (truncated: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ buffer: Buffer.concat(chunks), truncated });
    };
    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxBytes - total;
      if (buffer.length >= remaining) {
        if (remaining > 0) chunks.push(buffer.subarray(0, remaining));
        total += Math.max(0, remaining);
        (stream as { destroy?: () => void }).destroy?.();
        finish(true);
        return;
      }
      chunks.push(buffer);
      total += buffer.length;
    };
    const onEnd = (): void => finish(false);
    const onError = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
  });
}

export interface DemuxedOutput {
  stdout: string;
  stderr: string;
}

/**
 * Decode Docker's multiplexed stream format (8-byte header: type + length).
 * Plain (non-framed) streams are returned as stdout so TTY/legacy output works.
 */
export function demuxDockerOutput(buffer: Buffer): DemuxedOutput {
  if (buffer.length === 0) return { stdout: "", stderr: "" };
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let offset = 0;

  while (offset + 8 <= buffer.length) {
    const type = buffer[offset];
    if (type !== 1 && type !== 2) {
      return { stdout: buffer.toString("utf8"), stderr: "" };
    }
    const length = buffer.readUInt32BE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (length === 0) {
      offset = end;
      continue;
    }
    if (end > buffer.length) break;
    (type === 1 ? stdout : stderr).push(buffer.subarray(start, end));
    offset = end;
  }

  if (offset === 0) {
    return { stdout: buffer.toString("utf8"), stderr: "" };
  }
  return {
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  };
}
