// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StatusBar } from "./StatusBar.js";

afterEach(() => {
  cleanup();
});

describe("StatusBar", () => {
  it("shows the task state in Chinese", () => {
    render(
      <StatusBar
        taskName="扫码任务"
        taskStatus="paused"
        streamState={null}
        health="ok"
        tabCount={1}
      />,
    );
    expect(screen.getByText("已暂停")).toBeTruthy();
  });

  it("maps every known state", () => {
    const cases: [string, string][] = [
      ["pending", "待开始"],
      ["running", "运行中"],
      ["paused", "已暂停"],
      ["completed", "已完成"],
      ["cancelled", "已取消"],
    ];
    for (const [raw, label] of cases) {
      const { unmount } = render(
        <StatusBar taskName="t" taskStatus={raw} streamState={null} health="ok" tabCount={0} />,
      );
      expect(screen.getByText(label)).toBeTruthy();
      unmount();
    }
  });

  it("hides the status when no task is open", () => {
    render(
      <StatusBar taskName={null} taskStatus={null} streamState={null} health="down" tabCount={0} />,
    );
    expect(screen.getByText("后端不可达")).toBeTruthy();
    expect(screen.getByText("0 个标签")).toBeTruthy();
  });

  it("passes unknown states through verbatim", () => {
    render(
      <StatusBar taskName="t" taskStatus="weird" streamState={null} health="ok" tabCount={0} />,
    );
    expect(screen.getByText("weird")).toBeTruthy();
  });
});
