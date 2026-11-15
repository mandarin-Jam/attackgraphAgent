// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NoteDiscussionApi } from "../api/client.js";
import { NoteDiscussionModal } from "./NoteDiscussionModal.js";

afterEach(cleanup);

function api(overrides: Partial<NoteDiscussionApi> = {}): NoteDiscussionApi {
  return {
    startNoteDiscussion: vi.fn(async () => ({
      sessionId: "session-1",
      message: "**方向**：优先检查 JWT 校验",
    })),
    replyNoteDiscussion: vi.fn(async () => ({ message: "下一步：验证 token 过期策略" })),
    endNoteDiscussion: vi.fn(async () => {}),
    ...overrides,
  };
}

function renderModal(client: NoteDiscussionApi, onClose = vi.fn()) {
  return {
    onClose,
    ...render(
      <NoteDiscussionModal
        taskId="task-1"
        chain="root"
        noteId="U1"
        noteLines={["关注 JWT 处理"]}
        api={client}
        onClose={onClose}
      />,
    ),
  };
}

describe("NoteDiscussionModal", () => {
  it("opens the session, renders the frozen note, and supports follow-ups", async () => {
    const client = api();
    renderModal(client);

    expect(screen.getByRole("dialog", { name: "Agent 对注释的响应" })).toBeTruthy();
    expect(screen.getByText("关注 JWT 处理")).toBeTruthy();
    expect(screen.getByText(/回答只读；转交由目标 Agent 记录通信节点/)).toBeTruthy();
    expect(await screen.findByText(/优先检查 JWT 校验/)).toBeTruthy();
    expect(client.startNoteDiscussion).toHaveBeenCalledWith(
      "task-1",
      "root",
      "U1",
      expect.any(AbortSignal),
    );

    const input = screen.getByLabelText("继续追问");
    fireEvent.change(input, { target: { value: "下一步呢？" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(client.replyNoteDiscussion).toHaveBeenCalledWith(
        "task-1",
        "root",
        "session-1",
        "下一步呢？",
        expect.any(AbortSignal),
      ),
    );
    expect(await screen.findByText(/验证 token 过期策略/)).toBeTruthy();
    expect(screen.getByText("下一步呢？")).toBeTruthy();
  });

  it("shows when the proxy forwarded the turn to the task agent", async () => {
    const client = api({
      startNoteDiscussion: vi.fn(async () => ({
        sessionId: "session-1",
        message: "已转交给 root。",
        forwarded: true,
      })),
    });
    renderModal(client);

    expect(await screen.findByText(/已转交给任务 Agent/)).toBeTruthy();
  });

  it("keeps shift+enter as a newline instead of sending", async () => {
    const client = api();
    renderModal(client);
    await screen.findByText(/优先检查 JWT 校验/);

    const input = screen.getByLabelText("继续追问");
    fireEvent.change(input, { target: { value: "第一行" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });

    expect(client.replyNoteDiscussion).not.toHaveBeenCalled();
  });

  it("closes on Escape and the close button", async () => {
    const first = renderModal(api());
    await screen.findByText(/优先检查 JWT 校验/);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(first.onClose).toHaveBeenCalledTimes(1);

    first.unmount();
    const second = renderModal(api());
    await screen.findByText(/优先检查 JWT 校验/);
    fireEvent.click(screen.getByRole("button", { name: "关闭 Agent 响应" }));
    expect(second.onClose).toHaveBeenCalledTimes(1);
  });

  it("aborts the in-flight opening request and discards the session on unmount", async () => {
    let captured: AbortSignal | undefined;
    const client = api({
      startNoteDiscussion: vi.fn(
        (_taskId: string, _chain: string, _noteId: string, signal: AbortSignal) =>
          new Promise<never>(() => {
            captured = signal;
          }),
      ),
    });
    const view = renderModal(client);
    await waitFor(() => expect(captured).toBeDefined());

    view.unmount();
    expect(captured?.aborted).toBe(true);
    expect(client.endNoteDiscussion).not.toHaveBeenCalled();
  });

  it("closes the server session when the popup unmounts after a successful start", async () => {
    const client = api();
    const view = renderModal(client);
    await screen.findByText(/优先检查 JWT 校验/);

    view.unmount();
    expect(client.endNoteDiscussion).toHaveBeenCalledWith("task-1", "root", "session-1");
  });

  it("shows an opening error with retry", async () => {
    const start = vi
      .fn<NoteDiscussionApi["startNoteDiscussion"]>()
      .mockRejectedValueOnce(new Error("模型不可用"))
      .mockResolvedValueOnce({ sessionId: "session-2", message: "重试后的回答" });
    const client = api({ startNoteDiscussion: start });
    renderModal(client);

    expect((await screen.findByRole("alert")).textContent).toContain("模型不可用");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    expect(await screen.findByText("重试后的回答")).toBeTruthy();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("rolls back a failed follow-up and restores the draft", async () => {
    const reply = vi
      .fn<NoteDiscussionApi["replyNoteDiscussion"]>()
      .mockRejectedValueOnce(new Error("生成失败"))
      .mockResolvedValueOnce({ message: "恢复后的回答" });
    const client = api({ replyNoteDiscussion: reply });
    renderModal(client);
    await screen.findByText(/优先检查 JWT 校验/);

    const input = screen.getByLabelText("继续追问") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "会失败的问题" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect((await screen.findByRole("alert")).textContent).toContain("生成失败");
    expect((screen.getByLabelText("继续追问") as HTMLTextAreaElement).value).toBe("会失败的问题");
    expect(document.querySelector(".note-discussion-message.is-user")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText("恢复后的回答")).toBeTruthy();
    expect(reply).toHaveBeenCalledTimes(2);
  });

  it("restores focus to the element that opened the popup", async () => {
    const opener = document.createElement("button");
    opener.textContent = "打开";
    document.body.append(opener);
    opener.focus();

    const view = renderModal(api());
    await act(async () => {
      await Promise.resolve();
    });
    view.unmount();

    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
