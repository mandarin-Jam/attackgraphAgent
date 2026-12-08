// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SandboxTerminalApi, SandboxShell } from "./SandboxShell.js";

afterEach(() => {
  cleanup();
});

function api(overrides: Partial<SandboxTerminalApi> = {}): SandboxTerminalApi {
  return {
    openSandboxTerminal: vi.fn(async () => ({ url: "http://127.0.0.1:4567/token/" })),
    closeSandboxTerminal: vi.fn(async () => ({ closed: true })),
    ...overrides,
  };
}

describe("SandboxShell", () => {
  it("embeds the ttyd terminal for the selected task", async () => {
    const terminal = api();
    render(<SandboxShell taskId="t1" api={terminal} />);

    await waitFor(() => expect(terminal.openSandboxTerminal).toHaveBeenCalledWith("t1"));
    const webview = await waitFor(() => {
      const element = document.querySelector("webview");
      expect(element).toBeTruthy();
      return element as HTMLElement;
    });
    expect(webview.getAttribute("src")).toBe("http://127.0.0.1:4567/token/");
  });

  it("closes the host process when unmounted", async () => {
    const terminal = api();
    const { unmount } = render(<SandboxShell taskId="t1" api={terminal} />);
    await waitFor(() => expect(terminal.openSandboxTerminal).toHaveBeenCalled());

    unmount();

    await waitFor(() => expect(terminal.closeSandboxTerminal).toHaveBeenCalledWith("t1"));
  });

  it("shows the start failure and offers a retry", async () => {
    const terminal = api({
      openSandboxTerminal: vi.fn(async () => {
        throw new Error("任务沙箱未启动");
      }),
    });
    render(<SandboxShell taskId="t1" api={terminal} />);

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "任务沙箱未启动");
    expect(screen.getByRole("button", { name: "重连" })).toBeTruthy();
  });

  it("asks for a task first", () => {
    render(<SandboxShell taskId={null} api={api()} />);
    expect(screen.getByText(/先选择一个任务/)).toBeTruthy();
  });
});
