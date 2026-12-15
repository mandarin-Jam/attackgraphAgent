// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentLabel,
  buildChatEntries,
  type ChatClient,
  type ChatEntry,
  type ChatMessage,
  ChatPanel,
  chatParticipants,
  filterEntriesBySpeaker,
  isProcessMessage,
  mergeMessage,
  parseAgentTarget,
  targetEntryIndex,
  toolNameOf,
  visibleChatMessages,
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

/** 运行时写入的过程记录：两条推理 + 一条工具调用。 */
const PROCESS: ChatMessage[] = [
  {
    id: "p1",
    seq: 10,
    from: "composer",
    to: "composer",
    kind: "thought",
    body: "先确认目标端口",
    fromRole: "composer",
    createdAt: "2026-12-01T00:01:00.000Z",
  },
  {
    id: "p2",
    seq: 11,
    from: "composer",
    to: "composer",
    kind: "tool",
    body: "`shell`\n输入：`nmap`\n输出：22/open",
    refs: ["composer/N1"],
    fromRole: "composer",
    createdAt: "2026-12-01T00:01:01.000Z",
  },
  {
    id: "p3",
    seq: 12,
    from: "composer",
    to: "composer",
    kind: "thought",
    body: "再挑一个低成本入口",
    fromRole: "composer",
    createdAt: "2026-12-01T00:01:02.000Z",
  },
];

describe("ChatPanel", () => {
  const HISTORY: ChatMessage[] = [
    {
      id: "m1",
      seq: 1,
      from: "user",
      to: "composer",
      kind: "message",
      body: "检查 /admin 越权",
      fromName: "操作者",
      createdAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "m2",
      seq: 2,
      from: "sub-1",
      to: "composer",
      kind: "message",
      body: "已确认 SQL 注入",
      fromChain: "recon-1",
      fromRole: "task",
      createdAt: "2026-12-01T00:00:01.000Z",
    },
    {
      id: "m3",
      seq: 3,
      from: "composer",
      to: "user",
      kind: "output",
      body: "已收到，先做侦察",
      fromChain: "composer",
      fromRole: "composer",
      createdAt: "2026-12-01T00:00:02.000Z",
    },
    {
      id: "m4",
      seq: 4,
      from: "sub-1",
      to: "composer",
      kind: "message",
      body: "目录扫描完成",
      fromRole: "task",
      fromChain: "recon-1",
      createdAt: "2026-12-01T00:00:03.000Z",
    },
  ];

  it("shows everything the room produced, including agent-to-agent traffic", async () => {
    const api = client({ messages: vi.fn(async () => ({ messages: HISTORY })) });

    const { container } = render(<ChatPanel taskId="t1" api={api} />);

    expect(await screen.findByText("检查 /admin 越权")).toBeTruthy();
    expect(screen.getByText("已收到，先做侦察")).toBeTruthy();
    // 每个发言人各有标签；切到具体 agent 后其发言与过程记录都要看得到。
    fireEvent.click(await screen.findByRole("tab", { name: /recon-1/ }));
    await waitFor(() => expect(screen.getByText("已确认 SQL 注入")).toBeTruthy());
    expect(screen.getByText("目录扫描完成")).toBeTruthy();
    // 消息类别过滤器已删除，只剩对话 agent 标签。
    expect(container.querySelector(".chat-filter")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "消息过滤" })).toBeNull();
    expect(container.querySelector(".chat-agents")).toBeTruthy();
  });

  it("renders one single-select tab per speaker, never by message kind", async () => {
    const api = client({ messages: vi.fn(async () => ({ messages: HISTORY })) });

    const { container } = render(<ChatPanel taskId="t1" api={api} />);
    await screen.findByText("检查 /admin 越权");

    // 标签页：历史里出现过的每个发言人各一个，没有「全部」。
    const tabs = [...container.querySelectorAll(".chat-agents .chat-agent-tab")].map(
      (node) => node.textContent,
    );
    expect(tabs.join(" ")).toContain("composer");
    expect(screen.queryByRole("tab", { name: "全部" })).toBeNull();
    // 默认选中首个 agent。
    expect(screen.getByRole("tab", { name: /composer/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("renders an empty room without placeholder text", async () => {
    const api = client({ messages: vi.fn(async () => ({ messages: [] })) });

    const { container } = render(<ChatPanel taskId="t1" api={api} />);
    await waitFor(() => expect(api.messages).toHaveBeenCalled());
    expect(container.querySelectorAll(".chat-entry")).toHaveLength(0);
    expect(screen.queryByText(/还没有面向你的对话/)).toBeNull();
    expect(screen.queryByText("当前过滤条件下没有消息。")).toBeNull();
  });

  it("collapses fan-out copies of one operator message", async () => {
    const first = HISTORY[0];
    if (first === undefined) throw new Error("HISTORY fixture is empty");
    const grouped: ChatMessage[] = [
      { ...first, groupId: "g1", to: "composer" },
      { ...first, id: "m1b", groupId: "g1", to: "composer.recon", body: "检查 /admin 越权" },
    ];
    const api = client({ messages: vi.fn(async () => ({ messages: grouped })) });
    render(<ChatPanel taskId="t1" api={api} />);

    await waitFor(() => expect(api.messages).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByText("检查 /admin 越权")).toHaveLength(1));
  });

  it("posts the draft and clears it", async () => {
    const postMessage = vi.fn(async () => ({}));
    render(<ChatPanel taskId="t1" api={client({ postMessage })} />);

    fireEvent.change(screen.getByLabelText("消息内容"), {
      target: { value: "检查 /admin 越权" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    expect(postMessage).toHaveBeenCalledWith("t1", {
      from: "user",
      body: "检查 /admin 越权",
      broadcast: true,
    });
    await waitFor(() => expect(screen.getByLabelText("消息内容")).toHaveProperty("value", ""));
  });

  it("omits refs when nothing is referenced", async () => {
    const postMessage = vi.fn(async () => ({}));
    render(<ChatPanel taskId="t1" api={client({ postMessage })} />);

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
    const { container } = render(<ChatPanel taskId="t1" api={api} />);

    await screen.findByText("检查 /admin 越权");
    // 单 agent 视图：只显示当前 tag 的发言 + 操作者自己的消息。
    const allText = () => container.textContent ?? "";
    expect(allText()).toContain("已收到，先做侦察");
    fireEvent.click(screen.getByRole("tab", { name: /recon-1/ }));
    expect(allText()).toContain("已确认 SQL 注入");
    // 群聊布局：自己发的在右（.chat-entry-own），别人发的在左。
    const user = container.querySelector(".chat-entry.chat-entry-own");
    const agents = container.querySelectorAll(".chat-entry:not(.chat-entry-own)");
    expect(user?.textContent).toContain("检查 /admin 越权");
    expect(user?.textContent).toContain("你");
    // 所有 agent 输出都在左列，按 seq 顺序出现。
    const texts = [...agents].map((node) => node.textContent ?? "");
    expect(texts.some((text) => text.includes("已确认 SQL 注入"))).toBe(true);
  });

  it("renders the chat header without an all-agents tab", () => {
    render(<ChatPanel taskId="t1" api={client()} />);

    expect(screen.getByText("对话")).toBeTruthy();
    // 未加载到任何 agent 时不渲染「全部」。
    expect(screen.queryByRole("tab", { name: "全部" })).toBeNull();
    // 收起入口已移到活动栏，组件内部不再提供折叠按钮。
    expect(screen.queryByRole("button", { name: /收起对话区|展开对话区/ })).toBeNull();
  });

  it("folds tools statically while thoughts expand then auto-collapse", async () => {
    vi.useFakeTimers();
    try {
      const reply: ChatMessage = {
        id: "r1",
        seq: 13,
        from: "composer",
        to: "user",
        kind: "output",
        body: "扫描完成",
        fromChain: "composer",
        turnId: "t1",
        createdAt: "2026-12-01T00:01:03.000Z",
      };
      const withTurn = PROCESS.map((message) => ({ ...message, turnId: "t1" }));
      const api = client({ messages: vi.fn(async () => ({ messages: [...withTurn, reply] })) });
      const { container } = render(<ChatPanel taskId="t1" api={api} />);
      await act(async () => {
        await Promise.resolve();
      });

      // 群聊里只有一条回复气泡，过程挂在它下面。
      expect(screen.getByText("扫描完成")).toBeTruthy();
      expect(container.querySelectorAll(".chat-entry")).toHaveLength(1);

      // 工具：静态折叠，没有展开按钮，也不渲染工具行。
      expect(container.querySelector(".chat-tool-group .chat-process-static")).toBeTruthy();
      expect(container.querySelector(".chat-tool-group")?.textContent).toContain("⌨ 工具调用 1");
      expect(screen.queryByRole("button", { name: /工具调用/ })).toBeNull();
      expect(container.querySelector(".chat-tool-line")).toBeNull();

      // 思考：默认展开，正文可见。
      const thoughtToggle = screen.getByRole("button", { name: "收起思考过程" });
      expect(thoughtToggle.textContent).toContain("💭 思考过程 2");
      expect(screen.getByText("先确认目标端口")).toBeTruthy();
      expect(screen.getByText("再挑一个低成本入口")).toBeTruthy();

      // 输出完整后自动折叠。
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.queryByText("先确认目标端口")).toBeNull();
      expect(screen.getByRole("button", { name: "展开思考过程" })).toBeTruthy();

      // 顺序纵向排列：工具在前、思考在后。
      const stack = container.querySelector(".chat-process-stack");
      const groups = [...(stack?.querySelectorAll(":scope > .chat-process-group") ?? [])];
      expect(groups[0]?.classList.contains("chat-tool-group")).toBe(true);
      expect(groups[1]?.classList.contains("chat-thought-group")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("switches the chat to the selected agent tab", async () => {
    const api = client({ messages: vi.fn(async () => ({ messages: HISTORY })) });
    const { container } = render(<ChatPanel taskId="t1" api={api} />);
    await screen.findByText("检查 /admin 越权");

    // 对话标签列出了历史里出现过的发言人，默认选中首个。
    expect(await screen.findByRole("tab", { name: /recon-1/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /composer/ })).toBeTruthy();

    // 切到 recon-1：composer 的回复被筛掉，操作者消息仍然保留。
    fireEvent.click(screen.getByRole("tab", { name: /recon-1/ }));
    expect(screen.getByRole("tab", { name: /recon-1/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("检查 /admin 越权")).toBeTruthy();
    expect(screen.queryByText("已收到，先做侦察")).toBeNull();

    // 切回 composer：只看 composer 的发言与操作者消息。
    fireEvent.click(screen.getByRole("tab", { name: /composer/ }));
    expect(screen.getByText("已收到，先做侦察")).toBeTruthy();
    expect(container.querySelectorAll(".chat-entry").length).toBeGreaterThan(1);
  });
});

describe("thought nodes", () => {
  it("renders a tool record only as the static counter, never as a bubble with refs", async () => {
    const base = {
      from: "composer",
      fromName: "composer",
      fromChain: "composer",
      fromRole: "composer" as const,
      to: "user",
      turnId: "y",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const messages: ChatMessage[] = [
      {
        ...base,
        id: "t1",
        seq: 1,
        kind: "tool",
        body: "`exec_command`\n输入：ls",
        refs: ["composer/F1"],
      },
      { ...base, id: "th1", seq: 2, kind: "thought", body: "思考一下" },
      { ...base, id: "a2", seq: 3, kind: "output", body: "完成", turnId: "z" },
    ];
    const api = client({ messages: vi.fn(async () => ({ messages })) });
    const { container } = render(<ChatPanel taskId="t1" api={api} />);

    await screen.findByText("完成");
    // 工具/思考只进过程区。
    expect(screen.queryByText(/输入：ls/)).toBeNull();
    expect(container.querySelector(".chat-bubble.chat-kind-tool")).toBeNull();
    expect(container.querySelectorAll(".chat-tool-line")).toHaveLength(0);
  });

  it("never renders a tool record as a bubble or with node refs", async () => {
    const tool: ChatMessage = {
      id: "tool-1",
      seq: 1,
      from: "composer",
      fromName: "composer",
      fromChain: "composer",
      fromRole: "composer",
      to: "user",
      kind: "tool",
      body: "`exec_command`\n输入：ls\n输出：ok",
      refs: ["composer/F1"],
      turnId: "t-tool",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const api = client({ messages: vi.fn(async () => ({ messages: [tool] })) });
    const { container } = render(<ChatPanel taskId="t1" api={api} />);

    // 只作为过程区的「工具调用 1」计数，不再作为正文气泡出现。
    expect(await screen.findByText(/工具调用 1/)).toBeTruthy();
    expect(screen.queryByText(/输入：ls/)).toBeNull();
    expect(container.querySelector(".chat-bubble.chat-kind-tool")).toBeNull();
  });

  it("never renders node references on a thought bubble", async () => {
    const thought: ChatMessage = {
      id: "th-1",
      seq: 1,
      from: "composer",
      fromName: "composer",
      fromChain: "composer",
      fromRole: "composer",
      to: "user",
      kind: "thought",
      body: "正在检查登录接口的越权风险",
      refs: ["composer/N1"],
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const api = client({ messages: vi.fn(async () => ({ messages: [thought] })) });
    const { container } = render(<ChatPanel taskId="t1" api={api} />);

    // 单独的思考默认展开（无后续内容），正文可见且不带节点引用。
    expect(await screen.findByText("正在检查登录接口的越权风险")).toBeTruthy();
    // 思考明细不显示发言人/角色标签（只有正文）。
    expect(container.querySelector(".chat-thought-group .chat-message-role")).toBeNull();
    // 正文走 MarkdownText（.md-content），样式层负责去掉代码底色。
    expect(container.querySelector(".chat-thought-group .md-content")).toBeTruthy();
    expect(container.querySelector(".chat-thought-group .chat-process-body")).toBeTruthy();
  });
});

describe("mergeMessage", () => {
  it("appends new messages and keeps them ordered by seq", () => {
    const first: ChatMessage = {
      id: "a",
      seq: 1,
      from: "user",
      to: "composer",
      kind: "message",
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
      kind: "message",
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
    const { container } = render(<ChatPanel taskId="t1" api={api} />);
    await waitFor(() => expect(subscribeMessages).toHaveBeenCalled());

    // 正文长于一帧的吐字量，才能观察到"逐步出现"。
    const body = `已收到指令，正在分析目标端口。${"继续核验服务指纹与暴露面。".repeat(8)}`;
    push?.({
      id: "m-reply",
      seq: 1,
      from: "composer",
      to: "user",
      kind: "output",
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
      kind: "output",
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
    const { container } = render(<ChatPanel taskId="t1" api={api} />);
    expect(await screen.findByText("已收到，先做侦察")).toBeTruthy();

    push?.(reply);
    expect(container.querySelector(".chat-message-streaming")).toBeNull();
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
    render(<ChatPanel taskId="t1" api={api} />);

    await waitFor(() => expect(subscribeMessages).toHaveBeenCalledWith("t1", expect.any(Function)));
    push?.({
      id: "live",
      seq: 1,
      from: "composer",
      to: "user",
      kind: "output",
      body: "实时消息",
      createdAt: "",
    });
    expect(await screen.findByText("实时消息")).toBeTruthy();
  });
});

describe("chat scroll position", () => {
  it("does not move the list to the bottom when the user scrolled away", async () => {
    const messages: ChatMessage[] = [
      { id: "old", seq: 1, from: "composer", to: "user", kind: "output", body: "历史消息", createdAt: "" },
    ];
    let push: ((message: ChatMessage) => void) | undefined;
    const api = client({
      messages: vi.fn(async () => ({ messages })),
      subscribeMessages: vi.fn((_taskId: string, handler: (message: ChatMessage) => void) => {
        push = handler;
        return () => undefined;
      }),
    });
    const { container } = render(<ChatPanel taskId="t1" api={api} />);
    await screen.findByText("历史消息");
    const list = container.querySelector(".chat-messages") as HTMLDivElement;
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 300 });
    list.scrollTop = 100;
    push?.({ id: "new", seq: 2, from: "composer", to: "user", kind: "output", body: "新消息", createdAt: "" });
    await screen.findByText("新消息");
    expect(list.scrollTop).toBe(100);
  });
});

describe("agentLabel", () => {
  const base = {
    id: "m",
    seq: 1,
    from: "",
    to: "composer",
    kind: "message",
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
describe("Enter to send", () => {
  it("sends on Enter and keeps Shift+Enter for newlines", async () => {
    const postMessage = vi.fn(async () => ({}));
    render(<ChatPanel taskId="t1" api={client({ postMessage })} />);

    const input = screen.getByLabelText("消息内容");
    fireEvent.change(input, { target: { value: "继续侦察" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(postMessage).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
  });
});

describe("process records", () => {
  /** 一条普通对话消息，用于验证过程记录与对话互不干扰。 */
  const CONVERSATION: ChatMessage = {
    id: "c1",
    seq: 1,
    from: "user",
    to: "composer",
    kind: "message",
    body: "检查 /admin 越权",
    createdAt: "2026-12-01T00:00:00.000Z",
  };

  it("classifies only thought and tool as process", () => {
    expect(isProcessMessage(PROCESS[0] as ChatMessage)).toBe(true);
    expect(isProcessMessage(PROCESS[1] as ChatMessage)).toBe(true);
    expect(isProcessMessage(CONVERSATION)).toBe(false);
  });

  it("keeps process records alongside conversation so they can fold under a reply", () => {
    const messages = [CONVERSATION, ...PROCESS];
    const visible = visibleChatMessages(messages);

    // 过程记录随对话一起保留，渲染时折叠到所属回复下。
    expect(visible).toHaveLength(messages.length);
    expect(visible.filter(isProcessMessage)).toHaveLength(PROCESS.length);
  });

  it("reads the tool name from the first body line", () => {
    expect(toolNameOf(PROCESS[1] as ChatMessage)).toBe("shell");
    expect(toolNameOf(PROCESS[0] as ChatMessage)).toBeUndefined();
  });
});

describe("buildChatEntries", () => {
  const reply: ChatMessage = {
    id: "r1",
    seq: 20,
    from: "composer",
    to: "user",
    kind: "output",
    body: "扫描完成",
    fromChain: "composer",
    turnId: "t1",
    createdAt: "2026-12-01T00:02:00.000Z",
  };
  const withTurn = PROCESS.map((message) => ({ ...message, turnId: "t1" }));

  it("nests a turn's process records under its reply", () => {
    const entries = buildChatEntries([...withTurn, reply]);

    // One chat bubble, process folded beneath it — not four separate messages.
    expect(entries).toHaveLength(1);
    expect(entries[0]?.message.id).toBe("r1");
    const process = entries[0]?.process;
    expect(process?.thoughts).toHaveLength(2);
    expect(process?.tools).toHaveLength(1);
    expect(process?.summary).toBe("\u{1F4AD} 2 \u00b7 \u2328 1");
  });

  it("keeps legacy (no turnId) process records visible as their own entry", () => {
    // Old records carry no turnId, so they belong to no reply: show them rather
    // than silently dropping them.
    const entries = buildChatEntries([...PROCESS, reply]);

    expect(entries).toHaveLength(2);
    const legacy = entries.find((entry) => entry.message.id !== "r1");
    expect((legacy?.process?.thoughts.length ?? 0) + (legacy?.process?.tools.length ?? 0)).toBe(3);
    expect(entries.find((entry) => entry.message.id === "r1")?.process).toBeUndefined();
  });

  it("keeps operator messages and agent replies as separate entries", () => {
    const operator: ChatMessage = {
      id: "u1",
      seq: 1,
      from: "user",
      to: "composer",
      kind: "message",
      body: "开始",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const entries = buildChatEntries([operator, reply]);

    expect(entries.map((entry) => entry.message.id)).toEqual(["u1", "r1"]);
    expect(entries[0]?.speaker).toBeNull();
    expect(entries[1]?.speaker).toBe("composer");
  });

  it("does not lose process records that no reply claims", () => {
    const entries = buildChatEntries(withTurn);

    expect(entries).toHaveLength(1);
    const process = entries[0]?.process;
    expect((process?.thoughts.length ?? 0) + (process?.tools.length ?? 0)).toBe(3);
  });

  it("gives an output-less turn its own bubble instead of merging it away", () => {
    // Call 1 reasons + calls a tool but never answers (t0); call 2 answers (t1).
    // They are separate turns, so the silent one stays its own small entry.
    const processOnly = PROCESS.map((message) => ({ ...message, turnId: "t0" }));
    const entries = buildChatEntries([...processOnly, reply]);

    expect(entries).toHaveLength(2);
    expect(entries[0]?.message.body).toBe("");
    expect(entries[0]?.process?.thoughts).toHaveLength(2);
    expect(entries[0]?.process?.tools).toHaveLength(1);
    expect(entries[1]?.message.id).toBe("r1");
    expect(entries[1]?.process).toBeUndefined();
  });

  it("shows a turn's process only once when it produced several text replies", () => {
    // Two outputs in the same turn share one process group, on the last message.
    const followUp: ChatMessage = { ...reply, id: "r2", seq: 30, body: "当前进度：已注册" };
    const entries = buildChatEntries([...withTurn, reply, followUp]);

    expect(entries.map((entry) => entry.message.id)).toEqual(["r1", "r2"]);
    expect(entries[0]?.process).toBeUndefined();
    expect(entries[1]?.process?.thoughts).toHaveLength(2);
    expect(entries[1]?.process?.tools).toHaveLength(1);
  });

  it("keeps each turn's process on that turn, never the neighbour's", () => {
    // turn t1: [thought] [tool] → r1 ;  turn t2: [tool] → r2
    const marker = (
      id: string,
      seq: number,
      kind: "thought" | "tool",
      turn: string,
    ): ChatMessage => ({
      id,
      seq,
      from: "composer",
      to: "user",
      kind,
      body: kind === "tool" ? "`shell`\n输入：ls" : "先推理一次",
      fromChain: "composer",
      turnId: turn,
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    const first = marker("p1", 1, "thought", "t1");
    const second = marker("p2", 2, "tool", "t1");
    const mid = { ...reply, id: "r1", seq: 3, body: "下一步", turnId: "t1" };
    const later = marker("p3", 4, "tool", "t2");
    const last = { ...reply, id: "r2", seq: 5, body: "收尾", turnId: "t2" };
    const entries = buildChatEntries([first, second, mid, later, last]);

    expect(entries.map((entry) => entry.message.id)).toEqual(["r1", "r2"]);
    expect(entries[0]?.process?.thoughts.map((m) => m.id)).toEqual(["p1"]);
    expect(entries[0]?.process?.tools.map((m) => m.id)).toEqual(["p2"]);
    expect(entries[1]?.process?.thoughts).toHaveLength(0);
    expect(entries[1]?.process?.tools.map((m) => m.id)).toEqual(["p3"]);
  });

  it("keeps a trailing process-only turn visible when no reply follows", () => {
    const pending = PROCESS.map((message) => ({ ...message, turnId: "t0" }));
    const entries = buildChatEntries(pending);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.message.body).toBe("");
  });

  it("folds a long run's steps under the answer-only close, not one giant bubble", () => {
    // The loop tags each step with its own id and the closing answer with the
    // run's id: a 30-tool run must not stack every step on the last reply.
    const step = (n: number): ChatMessage => ({
      id: `step-${n}`,
      seq: n,
      from: "composer",
      to: "user",
      kind: n % 2 === 0 ? "tool" : "thought",
      body: n % 2 === 0 ? "`shell`\n输入：ls" : "推理一下",
      fromChain: "composer",
      turnId: `step-${n}`,
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    const steps = Array.from({ length: 30 }, (_value, index) => step(index + 1));
    const lastStep = steps.at(-1) as ChatMessage;
    const close: ChatMessage = {
      ...reply,
      id: "close",
      seq: 100,
      body: "SSTI 命中：直接泄漏 flag。先提交，再继续。",
      turnId: "run-1",
    };
    const entries = buildChatEntries([...steps, close]);

    // 每一步 + 收尾各一条；收尾那条不被任何一步堆叠成巨型气泡。
    expect(entries).toHaveLength(31);
    expect(entries.at(-1)?.message.id).toBe("close");
    expect(entries.at(-1)?.process).toBeUndefined();
    expect(entries.find((entry) => entry.message.id === lastStep.id)?.process).toBeDefined();
  });
});

describe("node and message bindings", () => {
  const reply: ChatMessage = {
    id: "m-reply",
    seq: 5,
    from: "composer",
    to: "user",
    kind: "output",
    body: "端口扫描完成，下一步验证弱口令。",
    refs: ["composer/A1", "recon-1/F2"],
    fromChain: "composer",
    fromRole: "composer",
    turnId: "t1",
    createdAt: "2026-12-01T00:00:05.000Z",
  };
  const earlier: ChatMessage = {
    id: "m-earlier",
    seq: 2,
    from: "user",
    to: "composer",
    kind: "message",
    body: "先看登录接口",
    createdAt: "2026-12-01T00:00:02.000Z",
  };

  it("renders refs as chips that jump to the node, hiding other agents' refs", async () => {
    const api = client({ messages: vi.fn(async () => ({ messages: [earlier, reply] })) });
    const opened: string[] = [];
    render(<ChatPanel taskId="t1" api={api} onOpenRef={(ref) => opened.push(ref)} />);

    const chip = await screen.findByRole("button", { name: /composer\/A1/ });
    // recon-1 不是当前对话标签，点了会跳到空画布，先不显示。
    expect(screen.queryByRole("button", { name: /recon-1\/F2/ })).toBeNull();

    fireEvent.click(chip);
    expect(opened).toEqual(["composer/A1"]);
  });

  it("reveals a message the canvas points at and marks its entry", async () => {
    const api = client({ messages: vi.fn(async () => ({ messages: [earlier, reply] })) });
    const { container } = render(
      <ChatPanel taskId="t1" api={api} highlightMessage={{ messageId: "m-earlier", nonce: 1 }} />,
    );

    await screen.findByText("先看登录接口");
    await waitFor(() =>
      expect(
        container
          .querySelector('.chat-entry[data-message-id="m-earlier"]')
          ?.classList.contains("is-highlighted"),
      ).toBe(true),
    );
  });

  it("points a process record at its turn's reply when the message entry is hidden", () => {
    const thought: ChatMessage = {
      id: "th-1",
      seq: 4,
      from: "composer",
      to: "user",
      kind: "thought",
      body: "看登录",
      fromChain: "composer",
      turnId: "t1",
      createdAt: "",
    };
    const entries = buildChatEntries([thought, earlier, reply]);
    // 思考记录随同轮的回复显示；找不到回复时才退回它自己。
    expect(entries[targetEntryIndex(entries, "th-1", "composer")]?.message.id).toBe("m-reply");
    expect(entries[targetEntryIndex(entries, "m-earlier", "composer")]?.message.id).toBe(
      "m-earlier",
    );
  });
});

describe("agent filter", () => {
  const entries: ChatEntry[] = [
    {
      message: {
        id: "a",
        seq: 1,
        from: "user",
        to: "group",
        kind: "message",
        body: "开始",
        createdAt: "",
      },
      speaker: null,
      process: undefined,
    },
    {
      message: {
        id: "b",
        seq: 2,
        from: "composer",
        to: "user",
        kind: "output",
        body: "收到",
        fromChain: "composer",
        createdAt: "",
      },
      speaker: "composer",
      process: undefined,
    },
    {
      message: {
        id: "c",
        seq: 3,
        from: "sub-1",
        to: "user",
        kind: "output",
        body: "侦察完成",
        fromChain: "recon-1",
        createdAt: "",
      },
      speaker: "recon-1",
      process: undefined,
    },
  ];

  it("keeps the selected agent's entries plus the operator", () => {
    const visible = filterEntriesBySpeaker(entries, "recon-1");

    expect(visible.map((entry) => entry.message.id)).toEqual(["a", "c"]);
  });

  it("keeps operator messages when no agent is active yet", () => {
    const visible = filterEntriesBySpeaker(entries, null);

    expect(visible.map((entry) => entry.message.id)).toEqual(["a"]);
  });

  it("switches between agents instead of accumulating them", () => {
    expect(filterEntriesBySpeaker(entries, "composer").map((entry) => entry.message.id)).toEqual([
      "a",
      "b",
    ]);
    expect(filterEntriesBySpeaker(entries, "recon-1").map((entry) => entry.message.id)).toEqual([
      "a",
      "c",
    ]);
  });

  it("lists each speaker once", () => {
    const messages = entries.map((entry) => entry.message);
    expect(chatParticipants(messages)).toEqual(["composer", "recon-1"]);
  });
});

describe("sub-agent output", () => {
  it("renders a task agent's own text and process, not just the composer's", async () => {
    // 每个 agent 的回合记录都带自己的 fromChain；会话框必须分开显示，
    // 否则操作者会以为只有 composer 在工作。
    const subThought: ChatMessage = {
      id: "s1",
      seq: 1,
      from: "agent-00001",
      fromName: "recon",
      fromChain: "recon-1",
      fromRole: "task",
      to: "user",
      kind: "thought",
      body: "先看 robots.txt",
      turnId: "st1",
      createdAt: "2026-12-13T10:00:01.000Z",
    };
    const subOutput: ChatMessage = {
      id: "s2",
      seq: 2,
      from: "agent-00001",
      fromName: "recon",
      fromChain: "recon-1",
      fromRole: "task",
      to: "user",
      kind: "output",
      body: "侦察完成，发现 3 个入口",
      turnId: "st1",
      createdAt: "2026-12-13T10:00:02.000Z",
    };
    const api = client({ messages: vi.fn(async () => ({ messages: [subThought, subOutput] })) });
    const { container } = render(<ChatPanel taskId="t1" api={api} />);

    // 子 agent 的答复文本可见。
    expect(await screen.findByText("侦察完成，发现 3 个入口")).toBeTruthy();
    // 它的推理默认展开，可见。
    expect(screen.getByText("先看 robots.txt")).toBeTruthy();
    // 发言人标签是子 agent 自己的名字。
    expect(container.textContent).toContain("recon");
    // 群聊成员里出现这个 chain。
    expect(chatParticipants([subThought, subOutput])).toEqual(["recon-1"]);
  });
});
