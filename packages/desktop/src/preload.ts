import { contextBridge, ipcRenderer } from "electron";

/**
 * 预加载脚本：只暴露桌面菜单需要的少量通道。
 *
 * 渲染进程默认没有 Node 权限（contextIsolation + nodeIntegration:false），
 * 这里用最小白名单避免把整个 ipcRenderer 泄给页面。
 */

export interface AttackgraphBridge {
  /** 桌面菜单「文件 → 新建任务」触发的回调，返回取消订阅函数。 */
  onNewTask: (handler: () => void) => () => void;
  /** 桌面菜单「配置 → 打开配置…」触发的回调。 */
  onOpenConfig: (handler: () => void) => () => void;
  /** 标记当前运行在桌面壳里，页面可据此隐藏/显示桌面专属 UI。 */
  isDesktop: true;
}

const bridge: AttackgraphBridge = {
  onNewTask: (handler) => {
    const listener = (): void => handler();
    ipcRenderer.on("attackgraph:new-task", listener);
    return () => ipcRenderer.removeListener("attackgraph:new-task", listener);
  },
  onOpenConfig: (handler) => {
    const listener = (): void => handler();
    ipcRenderer.on("attackgraph:open-config", listener);
    return () => ipcRenderer.removeListener("attackgraph:open-config", listener);
  },
  isDesktop: true,
};

contextBridge.exposeInMainWorld("attackgraph", bridge);
