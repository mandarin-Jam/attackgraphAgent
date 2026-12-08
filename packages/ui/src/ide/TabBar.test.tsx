// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TabBar } from "./TabBar.js";

afterEach(() => {
  cleanup();
});

describe("TabBar", () => {
  it("renders nothing without tabs or a back action", () => {
    const { container } = render(<TabBar tabs={[]} activeId={null} />);
    expect(container.firstChild).toBeNull();
  });

  it("shows the back button in the archived view", () => {
    const onBack = vi.fn();
    render(
      <TabBar tabs={[{ taskId: "a", title: "a" }]} activeId="a" onBackFromArchived={onBack} />,
    );
    const back = screen.getByRole("button", { name: "返回任务列表" });
    expect(back.textContent).toBe("返回");
    back.click();
    expect(onBack).toHaveBeenCalledOnce();
  });
});
