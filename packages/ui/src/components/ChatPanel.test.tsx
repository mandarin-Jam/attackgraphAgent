// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ChatClient, ChatPanel, type ChatReference } from "./ChatPanel.js";

afterEach(() => {
  cleanup();
});

function client(overrides: Partial<ChatClient> = {}): ChatClient {
  return {
    messages: vi.fn(async () => ({ messages: [] })),
    postMessage: vi.fn(async () => ({})),
    ...overrides,
  };
}

const REF: ChatReference = { chain: "root", nodeId: "N2", title: "登录接口" };

describe("ChatPanel", () => {
  it("renders the message history", async () => {
    const api = client({
      messages: vi.fn(async () => ({
        messages: [
          {
            id: "m1",
            from: "sub-1",
            to: "root",
            kind: "result",
            body: "已确认 SQL 注入",
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      })),
    });

    render(<ChatPanel taskId="t1" api={api} references={[]} onRemoveReference={vi.fn()} />);
    expect(await screen.findByText("已确认 SQL 注入")).toBeTruthy();
    expect(screen.getByText("结果")).toBeTruthy();
  });

  it("shows pending references as chips and can drop them", () => {
    const onRemoveReference = vi.fn();
    render(
      <ChatPanel
        taskId="t1"
        api={client()}
        references={[REF]}
        onRemoveReference={onRemoveReference}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /移除引用 N2/ }));
    expect(onRemoveReference).toHaveBeenCalledWith(REF);
  });

  it("posts the draft with reference ids and clears it", async () => {
    const postMessage = vi.fn(async () => ({}));
    const onSent = vi.fn();
    render(
      <ChatPanel
        taskId="t1"
        api={client({ postMessage })}
        references={[REF]}
        onRemoveReference={vi.fn()}
        onSent={onSent}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/说明你想让 root 做什么/), {
      target: { value: "检查 /admin 越权" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    expect(postMessage).toHaveBeenCalledWith("t1", {
      from: "user",
      to: "root",
      kind: "request",
      body: "检查 /admin 越权",
      refs: ["root/N2"],
    });
    expect(onSent).toHaveBeenCalled();
  });

  it("omits refs when nothing is referenced", async () => {
    const postMessage = vi.fn(async () => ({}));
    render(
      <ChatPanel
        taskId="t1"
        api={client({ postMessage })}
        references={[]}
        onRemoveReference={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/说明你想让 root 做什么/), {
      target: { value: "开始侦察" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    const calls = postMessage.mock.calls as unknown as [string, Record<string, unknown>][];
    expect(calls[0]?.[1]).toBeDefined();
    expect(calls[0]?.[1]).not.toHaveProperty("refs");
  });

  it("collapses to a single toggle", () => {
    const onToggleCollapse = vi.fn();
    render(
      <ChatPanel
        taskId="t1"
        api={client()}
        references={[]}
        onRemoveReference={vi.fn()}
        collapsed
        onToggleCollapse={onToggleCollapse}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /对话/ }));
    expect(onToggleCollapse).toHaveBeenCalled();
  });
});
