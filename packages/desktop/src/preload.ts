import { ATTACKGRAPH_EVENT_CHANNEL, type AttackgraphEventEnvelope } from "@attackgraph/ipc";
import { contextBridge, ipcRenderer, webUtils } from "electron";

/**
 * 预加载脚本：把主进程能力以最小白名单暴露给渲染进程。
 *
 * 渲染进程没有 Node 权限（contextIsolation + nodeIntegration:false），
 * 也不能访问 `ipcRenderer` 本身；这里只暴露「按频道调用」和「订阅事件」两件事。
 */

export interface AttackgraphBridge {
  isDesktop: true;
  /** 调用一个主进程通道，结果已解除 `InvokeResult` 包装，失败则抛错。 */
  invoke: (channel: string, input?: unknown) => Promise<unknown>;
  /** 订阅某个任务的事件流，返回取消订阅函数。 */
  subscribe: (taskId: string, handler: (envelope: AttackgraphEventEnvelope) => void) => () => void;
  /** 打开 `~/.config/attackgraph/config.yaml`。 */
  openConfigFile: () => Promise<{ path: string }>;
  /** 当前工作区根目录。 */
  dataRoot: () => Promise<{ root: string }>;
  /** 打开系统文件选择器，返回选中的本地文件（含宿主路径）。 */
  pickAttachments: () => Promise<{ name: string; path: string; bytes: number }[]>;
  /**
   * 把拖入渲染进程的 `File` 换成宿主路径。Electron 32+ 起 `File.path`
   * 不再暴露，必须经 preload 的 `webUtils` 获取（返回空串表示拿不到）。
   */
  getFilePath: (file: File) => string;
  /** 桌面菜单「文件 → 新建任务」触发的回调，返回取消订阅函数。 */
  onNewTask: (handler: () => void) => () => void;
  /** 桌面菜单「文件 → 归档任务」触发的回调。 */
  onArchivedTasks: (handler: () => void) => () => void;
  /** 桌面菜单「配置」触发的回调。 */
  onOpenConfig: (handler: () => void) => () => void;
  /** 同步原生窗口底色（浅/深），避免切换主题时白闪。 */
  setTheme: (mode: "light" | "dark") => void;
}

interface BridgeFailure {
  __attackgraphError?: boolean;
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
}

type InvokeReply = { ok: true; value: unknown } | { ok: false; error: BridgeFailure };

const bridge: AttackgraphBridge = {
  isDesktop: true,

  invoke: async (channel, input) => {
    const reply = (await ipcRenderer.invoke("attackgraph:invoke", channel, input)) as InvokeReply;
    if (reply.ok) return reply.value;
    const error = new Error(reply.error.message ?? "调用失败") as Error & {
      code?: string;
      details?: Record<string, unknown>;
    };
    error.name = "ApiClientError";
    error.code = reply.error.code ?? "IPC_ERROR";
    if (reply.error.details !== undefined) error.details = reply.error.details;
    throw error;
  },

  subscribe: (taskId, handler) => {
    void ipcRenderer.invoke("attackgraph:watch", taskId);
    const listener = (_event: unknown, envelope: AttackgraphEventEnvelope): void => {
      if (envelope?.taskId === taskId) handler(envelope);
    };
    ipcRenderer.on(ATTACKGRAPH_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.removeListener(ATTACKGRAPH_EVENT_CHANNEL, listener);
    };
  },

  openConfigFile: () =>
    ipcRenderer.invoke("attackgraph:open-config-file") as Promise<{ path: string }>,

  dataRoot: () => ipcRenderer.invoke("attackgraph:workspace:root") as Promise<{ root: string }>,

  pickAttachments: () =>
    ipcRenderer
      .invoke("attackgraph:invoke", "attackgraph:attachments:pick", undefined)
      .then((reply: InvokeReply) => {
        if (reply.ok) return reply.value as { name: string; path: string; bytes: number }[];
        throw new Error(reply.error.message ?? "无法选择附件");
      }),

  getFilePath: (file) => webUtils.getPathForFile(file),

  onNewTask: (handler) => {
    const listener = (): void => handler();
    ipcRenderer.on("attackgraph:new-task", listener);
    return () => ipcRenderer.removeListener("attackgraph:new-task", listener);
  },

  onArchivedTasks: (handler) => {
    const listener = (): void => handler();
    ipcRenderer.on("attackgraph:archived-tasks", listener);
    return () => ipcRenderer.removeListener("attackgraph:archived-tasks", listener);
  },

  onOpenConfig: (handler) => {
    const listener = (): void => handler();
    ipcRenderer.on("attackgraph:open-config", listener);
    return () => ipcRenderer.removeListener("attackgraph:open-config", listener);
  },

  setTheme: (mode) => {
    void ipcRenderer.invoke("attackgraph:set-theme", mode);
  },
};

contextBridge.exposeInMainWorld("attackgraph", bridge);
