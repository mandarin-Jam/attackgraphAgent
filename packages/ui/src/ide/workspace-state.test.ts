import { describe, expect, it } from "vitest";
import {
  closeTab,
  DEFAULT_SIDE_COLLAPSE,
  hasTab,
  MAX_TABS,
  type OpenTab,
  openTab,
  sectionFlex,
  syncTabTitles,
  tabOf,
  toggleSection,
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

describe("openTab", () => {
  it("appends a new tab and activates it", () => {
    const result = openTab([], tab("a"), null);
    expect(result.tabs).toEqual([tab("a")]);
    expect(result.activeId).toBe("a");
  });

  it("activates an existing tab without duplicating it", () => {
    const result = openTab([tab("a"), tab("b")], tab("a"), "b");
    expect(result.tabs).toHaveLength(2);
    expect(result.activeId).toBe("a");
  });

  it("never exceeds MAX_TABS and keeps the active tab", () => {
    let tabs: OpenTab[] = [];
    for (let index = 0; index < MAX_TABS; index += 1) {
      tabs = openTab(tabs, tab(`t${index}`), null).tabs;
    }
    const result = openTab(tabs, tab("new"), "t11");
    expect(result.tabs).toHaveLength(MAX_TABS);
    expect(hasTab(result.tabs, "new")).toBe(true);
    expect(hasTab(result.tabs, "t11")).toBe(true);
    expect(hasTab(result.tabs, "t0")).toBe(false);
  });
});

describe("closeTab", () => {
  it("activates the right neighbour when closing the active tab", () => {
    const result = closeTab([tab("a"), tab("b"), tab("c")], "b", "b");
    expect(result.tabs.map((item) => item.taskId)).toEqual(["a", "c"]);
    expect(result.activeId).toBe("c");
  });

  it("falls back to the left neighbour at the end of the list", () => {
    const result = closeTab([tab("a"), tab("b")], "b", "b");
    expect(result.activeId).toBe("a");
  });

  it("keeps the active tab when closing a background tab", () => {
    const result = closeTab([tab("a"), tab("b")], "a", "b");
    expect(result.activeId).toBe("b");
    expect(result.tabs.map((item) => item.taskId)).toEqual(["b"]);
  });

  it("returns a null active id when the last tab closes", () => {
    const result = closeTab([tab("a")], "a", "a");
    expect(result.tabs).toHaveLength(0);
    expect(result.activeId).toBeNull();
  });

  it("is a no-op for an unknown tab", () => {
    const result = closeTab([tab("a")], "zzz", "a");
    expect(result.tabs).toEqual([tab("a")]);
    expect(result.activeId).toBe("a");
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
