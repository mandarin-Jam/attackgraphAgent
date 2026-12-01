import type { TaskRecord } from "@attackgraph/shared";

/**
 * IDE 外壳的状态：打开的任务标签、当前激活标签、侧边栏视图。
 *
 * 这套状态刻意与路由解耦——标签页像 VS Code 一样可以同时开多个任务，
 * 而 URL 只记录"当前激活的是哪一个"，刷新后仍能恢复。
 */

export type ActivityView = "tasks" | "assets" | "vulns" | "reports";

export const ACTIVITY_VIEWS: readonly ActivityView[] = Object.freeze([
  "tasks",
  "assets",
  "vulns",
  "reports",
]);

export const ACTIVITY_LABELS: Readonly<Record<ActivityView, string>> = Object.freeze({
  tasks: "任务",
  assets: "资产",
  vulns: "漏洞",
  reports: "总结书",
});

/**
 * 左侧栏的两个纵向分区。
 *
 * 取消原先最左侧的图标活动栏后，任务与漏洞改为上下堆叠、各自可折叠，
 * 折起来时只留标题条，把高度让给另一个分区。
 */
export type SideSection = "tasks" | "vulns";

export const SIDE_SECTIONS: readonly SideSection[] = Object.freeze(["tasks", "vulns"]);

export const SIDE_SECTION_LABELS: Readonly<Record<SideSection, string>> = Object.freeze({
  tasks: "任务",
  vulns: "漏洞",
});

export interface SideCollapseState {
  tasks: boolean;
  vulns: boolean;
}

export const DEFAULT_SIDE_COLLAPSE: SideCollapseState = Object.freeze({
  tasks: false,
  vulns: false,
});

/** 折叠状态翻转；两个分区允许同时折叠。 */
export function toggleSection(state: SideCollapseState, section: SideSection): SideCollapseState {
  return { ...state, [section]: !state[section] };
}

/**
 * 分区高度权重：都展开时任务占 3/5、漏洞占 2/5；
 * 只有一个展开时它占满整个侧边栏。
 */
export function sectionFlex(state: SideCollapseState, section: SideSection): number {
  const collapsed = state[section];
  if (collapsed) return 0;
  const other: SideSection = section === "tasks" ? "vulns" : "tasks";
  if (state[other]) return 1;
  return section === "tasks" ? 3 : 2;
}

export interface OpenTab {
  taskId: string;
  /** 标签标题；任务被删除后可能只剩 id。 */
  title: string;
}

/** 最多同时打开的任务标签，超出时关闭最久未激活的。 */
export const MAX_TABS = 12;

/** 从任务记录生成标签，标题优先用任务名。 */
export function tabOf(task: Pick<TaskRecord, "id" | "name">): OpenTab {
  const title = task.name.trim();
  return { taskId: task.id, title: title === "" ? task.id : title };
}

export function hasTab(tabs: readonly OpenTab[], taskId: string): boolean {
  return tabs.some((tab) => tab.taskId === taskId);
}

/**
 * 打开标签。已存在时只移动位置不改标题（避免闪烁）。
 * 超过 {@link MAX_TABS} 时丢弃最前面的标签，但绝不丢弃 `activeId`。
 */
export function openTab(
  tabs: readonly OpenTab[],
  next: OpenTab,
  activeId: string | null,
): { tabs: OpenTab[]; activeId: string } {
  const existing = tabs.find((tab) => tab.taskId === next.taskId);
  if (existing !== undefined) {
    return { tabs: [...tabs], activeId: next.taskId };
  }
  const merged = [...tabs, next];
  if (merged.length <= MAX_TABS) return { tabs: merged, activeId: next.taskId };

  const keep = merged.filter((tab) => tab.taskId === activeId || tab.taskId === next.taskId);
  const rest = merged.filter((tab) => !keep.includes(tab));
  const overflow = merged.length - MAX_TABS;
  return { tabs: [...rest.slice(overflow), ...keep], activeId: next.taskId };
}

/** 关闭标签并决定下一个激活谁：优先右邻居，其次左邻居。 */
export function closeTab(
  tabs: readonly OpenTab[],
  taskId: string,
  activeId: string | null,
): { tabs: OpenTab[]; activeId: string | null } {
  const index = tabs.findIndex((tab) => tab.taskId === taskId);
  if (index === -1) return { tabs: [...tabs], activeId };
  const next = tabs.filter((tab) => tab.taskId !== taskId);
  if (activeId !== taskId) return { tabs: next, activeId };
  const fallback = next[index] ?? next[index - 1] ?? null;
  return { tabs: next, activeId: fallback?.taskId ?? null };
}

/** 任务列表刷新后用新名字更新标签标题。 */
export function syncTabTitles(tabs: readonly OpenTab[], tasks: readonly TaskRecord[]): OpenTab[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  let changed = false;
  const next = tabs.map((tab) => {
    const task = byId.get(tab.taskId);
    if (task === undefined) return tab;
    const fresh = tabOf(task);
    if (fresh.title === tab.title) return tab;
    changed = true;
    return fresh;
  });
  return changed ? next : [...tabs];
}
