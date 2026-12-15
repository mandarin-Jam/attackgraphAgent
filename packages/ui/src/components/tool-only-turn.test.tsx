// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildChatEntries, type ChatClient, type ChatMessage, ChatPanel } from "./ChatPanel.js";

afterEach(() => {
  cleanup();
});

function client(messages: ChatMessage[]): ChatClient {
  return {
    messages: vi.fn(async () => ({ messages })),
    postMessage: vi.fn(async () => ({})),
  };
}

/** 一轮只有工具调用、没有文本回复（截图中的情形）。 */
const TOOL_ONLY_TURN: ChatMessage[] = [
  {
    id: "op-1",
    seq: 1,
    from: "user",
    to: "group",
    kind: "request",
    body: "开始扫描",
    createdAt: "2026-12-13T10:00:00.000Z",
  },
  {
    id: "tool-1",
    seq: 2,
    from: "composer",
    to: "composer",
    kind: "tool",
    body: '`exec_command`\n输入：{"command":"cd /workspace && python3 -"}',
    fromChain: "composer",
    turnId: "turn-1",
    createdAt: "2026-12-13T10:00:01.000Z",
  },
];

describe("tool-only turns", () => {
  it("still renders one entry instead of vanishing", () => {
    const entries = buildChatEntries(TOOL_ONLY_TURN);

    // 操作者那条 + 工具那一轮。
    expect(entries).toHaveLength(2);
    expect(entries[1]?.process?.tools).toHaveLength(1);
  });

  it("shows the tool call in the panel without any reply text", async () => {
    const { container } = render(<ChatPanel taskId="t1" api={client(TOOL_ONLY_TURN)} />);

    await screen.findByText("开始扫描");
    // 工具调用静态折叠：「工具调用 1」标签直接可见，没有展开按钮。
    expect(container.querySelector(".chat-tool-group")?.textContent).toContain("⌨ 工具调用 1");
    expect(container.querySelector(".chat-entry")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /工具调用/ })).toBeNull();
    // 折叠态不渲染工具行。
    expect(container.querySelector(".chat-tool-line")).toBeNull();
  });
});
