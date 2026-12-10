// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentLabel,
  type ChatActivity,
  type ChatClient,
  type ChatMessage,
  ChatPanel,
  type ChatReference,
  mergeMessage,
  parseAgentTarget,
  refLabel,
} from "./ChatPanel.js";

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

const REF: ChatReference = { chain: "composer", nodeId: "N2", title: "登录接口" };

describe("ChatPanel", () => {
  const HISTORY: ChatMessage[] = [
    {
      id: "m1",
      seq: 1,
      from: "user",
      to: "composer",
      kind: "request",
      body: "检查 /admin 越权",
      fromName: "操作者",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "m2",
      seq: 2,
      from: "sub-1",
      to: "composer",
      kind: "request",
      body: "已确认 SQL 注入",
      fromRole: "task",
      createdAt: "2026-12-01T00:00:01.000Z",
    },
    {
      id: "m3",
      seq: 3,
      from: "composer",
      to: "user",
      kind: "reply",
      body: "已收到，先做侦察",
      fromRole: "composer",
      createdAt: "2026-12-01T00:00:02.000Z",
    },
    {
      id: "m4",
      seq: 4,
      from: "sub-1",
      to: "composer",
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

  it("renders no placeholder text when no message is visible", async () => {
    const api = client({ messages: vi.fn(async () => ({ messages: HISTORY.slice(1, 2) })) });

    render(<ChatPanel taskId="t1" api={api} references={[]} onRemoveReference={vi.fn()} />);
    await waitFor(() => expect(api.messages).toHaveBeenCalled());
    expect(screen.queryAllByRole("article")).toHaveLength(0);
    expect(screen.queryByText(/还没有面向你的对话/)).toBeNull();

    fireEvent.change(screen.getByRole("combobox", { name: "消息过滤" }), {
      target: { value: "all" },
    });
    expect(screen.queryByText("当前过滤条件下没有消息。")).toBeNull();
    expect(screen.queryByRole("article")).toBeTruthy();
  });

  it("collapses fan-out copies of one operator message", async () => {
    const first = HISTORY[0];
    if (first === undefined) throw new Error("HISTORY fixture is empty");
    const grouped: ChatMessage[] = [
      { ...first, groupId: "g1", to: "composer" },
      { ...first, id: "m1b", groupId: "g1", to: "composer.recon", body: "检查 /admin 越权" },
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

    fireEvent.click(screen.getByRole("button", { name: /移除引用 composer\.N2/ }));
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

    fireEvent.change(screen.getByLabelText("消息内容"), {
      target: { value: "检查 /admin 越权" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    expect(postMessage).toHaveBeenCalledWith("t1", {
      from: "user",
      kind: "request",
      body: "检查 /admin 越权",
      broadcast: true,
      refs: ["composer/N2"],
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

    fireEvent.change(screen.getByLabelText("消息内容"), {
      target: { value: "开始侦察" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    const calls = postMessage.mock.calls as unknown as [string, Record<string, unknown>][];
    expect(calls[0]?.[1]).toBeDefined();
    expect(calls[0]?.[1]).not.toHaveProperty("refs");
  });

  it("aligns operator bubbles right and agent bubbles left", async () => {
    const api = client({ messages: vi.fn(async () => ({ messages: HISTORY })) });
    const { container } = render(
      <ChatPanel taskId="t1" api={api} references={[]} onRemoveReference={vi.fn()} />,
    );

    await screen.findByText("检查 /admin 越权");
    const user = container.querySelector(".chat-message.chat-message-out");
    const agent = container.querySelector(".chat-message.chat-message-in");
    expect(user?.textContent).toContain("检查 /admin 越权");
    expect(user?.textContent).toContain("user");
    expect(agent?.textContent).toContain("已收到，先做侦察");
  });

  it("renders a static header without its own collapse control", () => {
    render(<ChatPanel taskId="t1" api={client()} references={[]} onRemoveReference={vi.fn()} />);

    expect(screen.getByText("对话")).toBeTruthy();
    // 收起入口已移到活动栏，组件内部不再提供折叠按钮。
    expect(screen.queryByRole("button", { name: /收起对话区|展开对话区/ })).toBeNull();
  });
});

describe("mergeMessage", () => {
  it("appends new messages and keeps them ordered by seq", () => {
    const first: ChatMessage = {
      id: "a",
      seq: 1,
      from: "user",
      to: "composer",
      kind: "request",
      body: "一",
      createdAt: "",
    };
    const second: ChatMessage = { ...first, id: "b", seq: 2, body: "二" };
    expect(mergeMessage([first], second).map((m) => m.id)).toEqual(["a", "b"]);
    // 乱序推送也按 seq 归位。
    expect(mergeMessage([second], first).map((m) => m.id)).toEqual(["a", "b"]);
  });

  it("is idempotent for a repeated push and replaces updates in place", () => {
    const first: ChatMessage = {
      id: "a",
      seq: 1,
      from: "user",
      to: "composer",
      kind: "request",
      body: "一",
      createdAt: "",
    };
    expect(mergeMessage([first], first)).toHaveLength(1);
    const updated = { ...first, body: "改" };
    const merged = mergeMessage([first], updated);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.body).toBe("改");
  });
});

describe("chat streaming", () => {
  it("types a posted reply out locally and renders it whole afterwards", async () => {
    let push: ((message: ChatMessage) => void) | undefined;
    const subscribeMessages = vi.fn((_taskId: string, handler: (message: ChatMessage) => void) => {
      push = handler;
      return () => undefined;
    });
    const api = client({ subscribeMessages });
    const { container } = render(
      <ChatPanel taskId="t1" api={api} references={[]} onRemoveReference={vi.fn()} />,
    );
    await waitFor(() => expect(subscribeMessages).toHaveBeenCalled());

    // 正文长于一帧的吐字量，才能观察到"逐步出现"。
    const body = `已收到指令，正在分析目标端口。${"继续核验服务指纹与暴露面。".repeat(8)}`;
    push?.({
      id: "m-reply",
      seq: 1,
      from: "composer",
      to: "user",
      kind: "reply",
      body,
      createdAt: "",
    });

    const bubble = () => container.querySelector(".chat-message-streaming");
    const partial = await waitFor(() => {
      const text = bubble()?.textContent ?? "";
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThan(body.length);
      return text;
    });
    expect(body.startsWith(partial)).toBe(true);

    await waitFor(() => expect(bubble()).toBeNull(), { timeout: 3000 });
    expect(container.textContent).toContain(body);
  });

  it("does not replay messages that were already loaded as history", async () => {
    const reply = {
      id: "m3",
      seq: 3,
      from: "composer",
      to: "user",
      kind: "reply",
      body: "已收到，先做侦察",
      createdAt: "",
    };
    let push: ((message: ChatMessage) => void) | undefined;
    const api = client({
      messages: vi.fn(async () => ({ messages: [reply] })),
      subscribeMessages: vi.fn((_taskId: string, handler: (message: ChatMessage) => void) => {
        push = handler;
        return () => undefined;
      }),
    });
    const { container } = render(
      <ChatPanel taskId="t1" api={api} references={[]} onRemoveReference={vi.fn()} />,
    );
    expect(await screen.findByText("已收到，先做侦察")).toBeTruthy();

    push?.(reply);
    expect(container.querySelector(".chat-message-streaming")).toBeNull();
  });
});

describe("live progress", () => {
  it("shows what the agent is doing while the run is silent", async () => {
    let progress: ((event: ChatActivity) => void) | undefined;
    const api = client({
      subscribeProgress: vi.fn((_taskId: string, handler: (event: ChatActivity) => void) => {
        progress = handler;
        return () => undefined;
      }),
    });
    const { container } = render(
      <ChatPanel taskId="t1" api={api} references={[]} onRemoveReference={vi.fn()} />,
    );
    await waitFor(() => expect(progress).toBeDefined());

    act(() => {
      progress?.({
        event: "graph.progress",
        payload: { nodeId: "A1", status: "running", title: "爆破登录接口" },
      });
    });
    expect(container.querySelector(".chat-activity")?.textContent).toContain("爆破登录接口");

    act(() => {
      progress?.({ event: "agent.activity", payload: { kind: "tool_start", tool: "shell" } });
    });
    expect(container.querySelector(".chat-activity")?.textContent).toContain("shell");

    act(() => {
      progress?.({ event: "agent.activity", payload: { kind: "tool_end", tool: "shell" } });
    });
    expect(container.querySelector(".chat-activity")).toBeNull();
  });
});

describe("live message subscription", () => {
  it("appends messages pushed by the transport without polling", async () => {
    let push: ((message: ChatMessage) => void) | undefined;
    const subscribeMessages = vi.fn((_taskId: string, handler: (message: ChatMessage) => void) => {
      push = handler;
      return () => undefined;
    });
    const api = client({ subscribeMessages });
    render(<ChatPanel taskId="t1" api={api} references={[]} onRemoveReference={vi.fn()} />);

    await waitFor(() => expect(subscribeMessages).toHaveBeenCalledWith("t1", expect.any(Function)));
    push?.({
      id: "live",
      seq: 1,
      from: "composer",
      to: "user",
      kind: "reply",
      body: "实时消息",
      createdAt: "",
    });
    expect(await screen.findByText("实时消息")).toBeTruthy();
  });
});

describe("agentLabel", () => {
  const base = {
    id: "m",
    seq: 1,
    from: "",
    to: "composer",
    kind: "request",
    body: "",
    createdAt: "",
  };

  it("uses the concrete name for task agents", () => {
    expect(
      agentLabel({ ...base, from: "task-agent-1", fromName: "侦察员", fromRole: "task" }),
    ).toBe("侦察员");
  });

  it("keeps the composer role name as the label", () => {
    expect(
      agentLabel({ ...base, from: "composer", fromName: "composer", fromRole: "composer" }),
    ).toBe("composer");
  });

  it("labels operator messages as user", () => {
    expect(agentLabel({ ...base, from: "user", fromName: "操作者" })).toBe("user");
  });
});

describe("parseAgentTarget", () => {
  const agents = ["composer", "recon", "exploit-1"];

  it("routes a leading @agent to a single recipient", () => {
    expect(parseAgentTarget("@recon 看一下 8080", agents)).toEqual({
      target: "recon",
      body: "看一下 8080",
    });
  });

  it("treats a message without a known @name as an announcement", () => {
    expect(parseAgentTarget("全体注意", agents)).toEqual({ target: null, body: "全体注意" });
    expect(parseAgentTarget("@unknown 你好", agents)).toEqual({
      target: null,
      body: "@unknown 你好",
    });
  });

  it("only honours @ at the start of the draft", () => {
    expect(parseAgentTarget("请 @recon 处理", agents)).toEqual({
      target: null,
      body: "请 @recon 处理",
    });
  });
});

describe("refLabel", () => {
  it("formats chain/node as agent.节点编号", () => {
    expect(refLabel("composer/N3")).toBe("composer.N3");
    expect(refLabel("recon/F12")).toBe("recon.F12");
  });

  it("leaves bare values untouched", () => {
    expect(refLabel("N3")).toBe("N3");
  });
});

describe("Enter to send", () => {
  it("sends on Enter and keeps Shift+Enter for newlines", async () => {
    const postMessage = vi.fn(async () => ({}));
    render(
      <ChatPanel
        taskId="t1"
        api={client({ postMessage })}
        references={[]}
        onRemoveReference={vi.fn()}
      />,
    );

    const input = screen.getByLabelText("消息内容");
    fireEvent.change(input, { target: { value: "继续侦察" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(postMessage).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
  });
});
