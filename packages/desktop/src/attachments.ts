import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { PickedFile } from "@attackgraph/ipc";
import type { UploadAttachment } from "@attackgraph/shared";

/**
 * 附件的主机侧读写。渲染进程只能拿到路径和文件名，真正读取发生在这里，
 * 这样界面永远不需要文件内容，也不会把宿主路径交给服务端去信任。
 */

/** 仅供界面展示：文件名与大小；读取失败的文件直接跳过。 */
export async function describePickedFiles(paths: readonly string[]): Promise<PickedFile[]> {
  const files: PickedFile[] = [];
  for (const path of paths) {
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      files.push({ name: basename(path), path, bytes: info.size });
    } catch {
      // 选中的文件可能在确认后被移动或删除，静默忽略。
    }
  }
  return files;
}

/**
 * 把本地文件读成可跨 IPC 传输、并能直接写入沙箱的载荷。
 * 可解码为 UTF-8 且体积不大的文件以文本传输，其余走 base64。
 */
export async function readFilesForUpload(paths: readonly string[]): Promise<UploadAttachment[]> {
  const files: UploadAttachment[] = [];
  for (const path of paths) {
    const buffer = await readFile(path);
    const name = basename(path);
    const text = buffer.toString("utf8");
    // 只有字节完全可逆才按文本传输；非法 UTF-8 会解码成替换符，长度对不上。
    const isUtf8 = !text.includes("\u0000") && Buffer.from(text, "utf8").equals(buffer);
    files.push(
      isUtf8
        ? { name, content: text, encoding: "utf8" }
        : { name, content: buffer.toString("base64"), encoding: "base64" },
    );
  }
  return files;
}
