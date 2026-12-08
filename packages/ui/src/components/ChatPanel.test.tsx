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
  const HISTORY = [
    {
      id: "m1",
      from: "user",
      to: "root",
      kind: "request",
      body: "检查 /admin 越权",
      fromName: "操作者",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "m2",
      from: "sub-1",
      to: "root",
      kind: "request",
      body: "已确认 SQL 注入",
      fromRole: "task",
      createdAt: "2026-12-01T00:00:01.000Z",
    },
    {
      id: "m3",
      from: "root",
      to: "user",
      kind: "reply",
      body: "已收到，先做侦察",
      fromRole: "composer",
      createdAt: "2026-12-01T00:00:02.000Z",
    },
    {
      id: "m4",
      from: "sub-1",
      to: "root",
      kind: "inform",
      body: "目录扫描完成",
      fromRole: "task",
      createdAt: "2026-12-01T00:00:03.000Z",
    },
  ];

  it("hides agent-to-agent traffic by default and shows operator messages", async () => {
    const api = client({ messages: vi.fn(async () => ({ messages: HISTORY })) });

    render(<ChatPanel taskId="t1" api={api} references={[]} onRemoveReference={vi.fn()} />);

    expect(await screen.findByText("检查 /admin 越权")).toBeTruthy();
    expect(screen.getByText("已收到，先做侦察")).toBeTruthy();
    expect(screen.queryByText("已确认 SQL 注入")).toBeNull();
    expect(screen.queryByText("目录扫描完成")).toBeNull();
    expect(screen.getByRole("combobox", { name: "消息过滤" })).toHaveProperty(
      "value",
      "conversation",
    );
  });

  it("can switch to all messages or a single kind", async () => {
    const api = client({ messages: vi.fn(async () => ({ messages: HISTORY })) });

    render(<ChatPanel taskId="t1" api={api} references={[]} onRemoveReference={vi.fn()} />);
    await screen.findByText("检查 /admin 越权");

    const filter = screen.getByRole("combobox", { name: "消息过滤" });
    fireEvent.change(filter, { target: { value: "all" } });
    expect(screen.getByText("已确认 SQL 注入")).toBeTruthy();
    expect(screen.getByText("目录扫描完成")).toBeTruthy();

    fireEvent.change(filter, { target: { value: "inform" } });
    expect(screen.queryByText("检查 /admin 越权")).toBeNull();
    expect(screen.getByText("目录扫描完成")).toBeTruthy();
  });

  it("renders a placeholder when the filter hides everything", async () => {
    const api = client({ messages: vi.fn(async () => ({ messages: HISTORY.slice(1, 2) })) });

    render(<ChatPanel taskId="t1" api={api} references={[]} onRemoveReference={vi.fn()} />);
    expect(await screen.findByText("当前过滤条件下没有消息。")).toBeTruthy();
  });

  it("collapses fan-out copies of one operator message", async () => {
    const grouped = [
      { ...HISTORY[0]!, groupId: "g1", to: "root" },
      { ...HISTORY[0]!, id: "m1b", groupId: "g1", to: "root.recon", body: "检查 /admin 越权" },
    ];
    const api = client({ messages: vi.fn(async () => ({ messages: grouped })) });
    render(<ChatPanel taskId="t1" api={api} references={[]} onRemoveReference={vi.fn()} />);

    await waitFor(() => expect(screen.getAllByText("检查 /admin 越权")).toHaveLength(1));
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

  it("renders a static header without its own collapse control", () => {
    render(<ChatPanel taskId="t1" api={client()} references={[]} onRemoveReference={vi.fn()} />);

    expect(screen.getByText("对话")).toBeTruthy();
    // 收起入口已移到活动栏，组件内部不再提供折叠按钮。
    expect(screen.queryByRole("button", { name: /收起对话区|展开对话区/ })).toBeNull();
  });
});
