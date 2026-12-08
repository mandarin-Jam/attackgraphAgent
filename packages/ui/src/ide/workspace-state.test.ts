import { describe, expect, it } from "vitest";
import {
  DEFAULT_SIDE_COLLAPSE,
  type OpenTab,
  sectionFlex,
  syncTabTitles,
  tabOf,
  toggleSection,
  visibleTasksForView,
} from "./workspace-state.js";

const tab = (taskId: string, title = taskId): OpenTab => ({ taskId, title });

describe("tabOf", () => {
  it("uses the trimmed task name", () => {
    expect(tabOf({ id: "t1", name: "  扫码任务  " })).toEqual({ taskId: "t1", title: "扫码任务" });
  });

  it("falls back to the id when the name is blank", () => {
    expect(tabOf({ id: "t1", name: "   " })).toEqual({ taskId: "t1", title: "t1" });
  });
});

describe("syncTabTitles", () => {
  it("updates titles from the refreshed task list", () => {
    const next = syncTabTitles([tab("a", "旧名")], [{ id: "a", name: "新名" } as never]);
    expect(next[0]?.title).toBe("新名");
  });

  it("leaves tabs whose task disappeared untouched", () => {
    const next = syncTabTitles([tab("a", "保留")], []);
    expect(next[0]?.title).toBe("保留");
  });
});

describe("visibleTasksForView", () => {
  const tasks = [
    { id: "a", status: "running" },
    { id: "b", status: "archived" },
    { id: "c", status: "completed" },
  ] as never[];

  it("hides archived tasks from the normal list", () => {
    expect(visibleTasksForView(tasks, false).map((task) => task.id)).toEqual(["a", "c"]);
  });

  it("shows only archived tasks in the archived view", () => {
    expect(visibleTasksForView(tasks, true).map((task) => task.id)).toEqual(["b"]);
  });
});

describe("side sections", () => {
  it("starts with both sections expanded", () => {
    expect(DEFAULT_SIDE_COLLAPSE).toEqual({ tasks: false, vulns: false });
  });

  it("toggles one section without touching the other", () => {
    const next = toggleSection(DEFAULT_SIDE_COLLAPSE, "vulns");
    expect(next).toEqual({ tasks: false, vulns: true });
  });

  it("lets both sections collapse at once", () => {
    let state = toggleSection(DEFAULT_SIDE_COLLAPSE, "tasks");
    state = toggleSection(state, "vulns");
    expect(state).toEqual({ tasks: true, vulns: true });
  });

  it("gives tasks more room than vulns when both are open", () => {
    const state = DEFAULT_SIDE_COLLAPSE;
    expect(sectionFlex(state, "tasks")).toBeGreaterThan(sectionFlex(state, "vulns"));
  });

  it("gives the open section all the room when the other is collapsed", () => {
    expect(sectionFlex({ tasks: false, vulns: true }, "tasks")).toBe(1);
    expect(sectionFlex({ tasks: true, vulns: false }, "vulns")).toBe(1);
  });

  it("returns zero flex for a collapsed section", () => {
    expect(sectionFlex({ tasks: true, vulns: false }, "tasks")).toBe(0);
  });
});
