import { AttackgraphError } from "@attackgraph/shared";

export interface TarEntry {
  name: string;
  type: string;
  size: number;
  data: Buffer;
  linkName?: string;
}

const BLOCK = 512;

function readString(buffer: Buffer, start: number, length: number): string {
  const slice = buffer.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf8");
}

function parseOctal(buffer: Buffer, start: number, length: number): number {
  const value = readString(buffer, start, length).trim();
  if (value.length === 0) return 0;
  const parsed = Number.parseInt(value, 8);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function isZeroBlock(buffer: Buffer, offset: number): boolean {
  for (let index = offset; index < offset + BLOCK; index += 1) {
    if (buffer[index] !== 0) return false;
  }
  return true;
}

function headerChecksum(header: Buffer): number {
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0);
  }
  return sum;
}

function parsePaxPath(data: Buffer): string | undefined {
  const text = data.toString("utf8");
  for (const line of text.split("\n")) {
    const space = line.indexOf(" ");
    if (space === -1) continue;
    const length = Number.parseInt(line.slice(0, space), 10);
    if (Number.isNaN(length)) continue;
    const record = line.slice(space + 1);
    const equals = record.indexOf("=");
    if (equals === -1) continue;
    if (record.slice(0, equals) === "path") return record.slice(equals + 1);
  }
  return undefined;
}

/**
 * Minimal ustar/PAX reader for Docker archives. Supports the entry types the
 * sandbox needs (regular files, directories, symlinks) and GNU long names.
 */
export function parseTar(buffer: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  let pendingName: string | undefined;

  while (offset + BLOCK <= buffer.length) {
    if (isZeroBlock(buffer, offset)) break;
    const header = buffer.subarray(offset, offset + BLOCK);
    const expected = parseOctal(header, 148, 8);
    if (expected !== headerChecksum(header)) {
      throw new AttackgraphError("SANDBOX_ERROR", "无法解析 Docker 归档（tar 校验失败）");
    }

    const type = readString(header, 156, 1) || "0";
    const size = parseOctal(header, 124, 12);
    const prefix = readString(header, 345, 155);
    const headerName = readString(header, 0, 100);
    const linkName = readString(header, 157, 100);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > buffer.length) {
      throw new AttackgraphError("SANDBOX_ERROR", "Docker 归档被截断");
    }
    const data = buffer.subarray(dataStart, dataEnd);

    if (type === "L") {
      pendingName = data.toString("utf8").replace(/\0+$/, "");
    } else if (type === "x") {
      const path = parsePaxPath(data);
      if (path !== undefined) pendingName = path;
    } else if (type !== "g") {
      const name = pendingName ?? (prefix.length > 0 ? `${prefix}/${headerName}` : headerName);
      pendingName = undefined;
      entries.push({
        name,
        type: type === "\0" ? "0" : type,
        size,
        data,
        ...(linkName.length === 0 ? {} : { linkName }),
      });
    }

    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
  }

  return entries;
}

/** Pick a regular file from a single-path Docker archive. */
export function selectArchiveFile(
  entries: readonly TarEntry[],
  path: string,
): TarEntry | undefined {
  const target = path.replace(/^\/+/, "").replace(/\/+$/, "");
  const basename = target.split("/").pop() ?? target;
  const files = entries.filter((entry) => entry.type === "0");
  return (
    files.find((entry) => entry.name === target) ??
    files.find((entry) => entry.name.replace(/^\.\//, "") === target) ??
    files.find((entry) => (entry.name.split("/").pop() ?? entry.name) === basename)
  );
}
