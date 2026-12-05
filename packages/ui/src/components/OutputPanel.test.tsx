// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendLog, getLogs, resetLogsForTest } from "../logs/log-store.js";
import { OutputPanel } from "./OutputPanel.js";

beforeEach(() => {
  resetLogsForTest();
});

afterEach(() => {
  cleanup();
});

describe("OutputPanel", () => {
  it("renders entries, counts errors, and clears the log", () => {
    appendLog("info", "ui", "已启动");
    appendLog("error", "task", "启动失败");

    render(<OutputPanel collapsed={false} onToggle={vi.fn()} />);

    expect(screen.getByText("已启动")).toBeTruthy();
    expect(screen.getByText("启动失败")).toBeTruthy();
    expect(screen.getByText("1", { selector: ".output-panel-error-count" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "清空" }));

    expect(getLogs()).toHaveLength(0);
    expect(screen.getByText("暂无输出。")).toBeTruthy();
  });

  it("keeps the header but hides the log body when collapsed", () => {
    render(<OutputPanel collapsed={true} onToggle={vi.fn()} />);

    expect(screen.getByRole("button", { name: /输出/ })).toBeTruthy();
    expect(screen.queryByRole("log")).toBeNull();
  });

  it("filters to errors only", () => {
    appendLog("info", "ui", "正常信息");
    appendLog("error", "task", "错误信息");

    render(<OutputPanel collapsed={false} onToggle={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "仅错误" }));

    expect(screen.queryByText("正常信息")).toBeNull();
    expect(screen.getByText("错误信息")).toBeTruthy();
  });
});
