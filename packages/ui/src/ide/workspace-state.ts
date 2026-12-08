import type { TaskRecord } from "@attackgraph/shared";

/**
 * IDE 外壳的状态：打开的任务标签、当前激活标签、侧边栏视图。
 *
 * 这套状态刻意与路由解耦——标签页像 VS Code 一样可以同时开多个任务，
 * 而 URL 只记录"当前激活的是哪一个"，刷新后仍能恢复。
 */

export type SideSection = "tasks" | "vulns";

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

/** 从任务记录生成标签，标题优先用任务名。 */
export function tabOf(task: Pick<TaskRecord, "id" | "name">): OpenTab {
  const title = task.name.trim();
  return { taskId: task.id, title: title === "" ? task.id : title };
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

/**
 * 按视图筛选任务：归档视图只保留已归档任务，普通视图隐藏已归档任务。
 */
export function visibleTasksForView(tasks: readonly TaskRecord[], archived: boolean): TaskRecord[] {
  return tasks.filter((task) => (task.status === "archived") === archived);
}
