import { type ElementType, useEffect, useState } from "react";
import { errorText, logError } from "../logs/log-store.js";

/**
 * 输出栏的「沙箱」页：内嵌宿主侧 ttyd 提供的 Web 终端。
 *
 * ttyd 自带 PTY、WebSocket、xterm.js、键盘输入、窗口 resize 与粘贴处理，
 * 这里只负责「为任务拉起/关闭一个 ttyd 进程」并把返回的 loopback URL
 * 放进 Electron `<webview>`，不再维护自定义的终端输入/输出协议。
 */

export interface SandboxTerminalApi {
  openSandboxTerminal(taskId: string): Promise<{ url: string }>;
  closeSandboxTerminal(taskId: string): Promise<{ closed: boolean }>;
}

export interface SandboxShellProps {
  taskId: string | null;
  api?: SandboxTerminalApi;
}

/** `<webview>` 是 Electron 注入的自定义元素，React 没有对应的 JSX 类型。 */
const Webview = "webview" as unknown as ElementType;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function SandboxShell({ taskId, api }: SandboxShellProps) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [generation, setGeneration] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: generation is the reconnect trigger
  useEffect(() => {
    if (api === undefined || taskId === null) return;
    let active = true;
    setUrl(null);
    setError(null);
    setLoading(true);

    void api
      .openSandboxTerminal(taskId)
      .then((terminal) => {
        if (active) setUrl(terminal.url);
      })
      .catch((reason: unknown) => {
        logError("sandbox", errorText(reason));
        if (active) setError(messageOf(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      void api.closeSandboxTerminal(taskId).catch(() => undefined);
    };
  }, [api, generation, taskId]);

  if (taskId === null) {
    return <p className="output-panel-empty">先选择一个任务，才能进入它的沙箱终端。</p>;
  }
  if (api === undefined) {
    return <p className="output-panel-empty">当前环境没有可用的沙箱终端通道。</p>;
  }

  return (
    <div className="sandbox-shell">
      {error !== null && (
        <div className="sandbox-shell-error-bar">
          <span role="alert">{error}</span>
          <button
            type="button"
            className="button button-small"
            onClick={() => setGeneration((value) => value + 1)}
          >
            重连
          </button>
        </div>
      )}

      {url === null ? (
        <p className="output-panel-empty">{loading ? "正在启动沙箱终端…" : "（终端未启动）"}</p>
      ) : (
        <Webview
          src={url}
          className="sandbox-shell-webview"
          // ttyd 是本地一次性页面，不需要弹窗与 Node 能力。
          allowpopups="false"
          partition="persist:sandbox-terminal"
        />
      )}
    </div>
  );
}
