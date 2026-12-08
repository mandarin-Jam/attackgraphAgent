import type { AttackgraphEventEnvelope } from "@attackgraph/ipc";

/**
 * 桌面壳通过 preload 注入的最小接口。
 *
 * 浏览器里直接打开时 `window.attackgraph` 为 undefined，
 * 所有桌面专属能力都必须先判空再用。
 */
export interface DesktopBridge {
  invoke(channel: string, input?: unknown): Promise<unknown>;
  subscribe(taskId: string, handler: (envelope: AttackgraphEventEnvelope) => void): () => void;
  openConfigFile?: () => Promise<{ path: string }>;
  dataRoot?: () => Promise<{ root: string }>;
  pickAttachments?: () => Promise<{ name: string; path: string; bytes: number }[]>;
  /** 把拖入的 `File` 换成宿主路径（Electron `webUtils.getPathForFile`）。 */
  getFilePath?: (file: File) => string;
  onNewTask: (handler: () => void) => () => void;
  onArchivedTasks: (handler: () => void) => () => void;
  onOpenConfig: (handler: () => void) => () => void;
  /** 同步原生窗口底色（浅/深），避免切换主题时白闪；非桌面端可缺省。 */
  setTheme?: (mode: "light" | "dark") => void;
  isDesktop: true;
}

declare global {
  interface Window {
    attackgraph?: DesktopBridge;
  }
}

/** 取桌面桥接；非桌面环境返回 undefined。 */
export function desktopBridge(): DesktopBridge | undefined {
  return typeof window === "undefined" ? undefined : window.attackgraph;
}
