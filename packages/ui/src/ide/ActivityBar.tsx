import type { ReactNode } from "react";
import { ACTIVITY_LABELS, ACTIVITY_VIEWS, type ActivityView } from "./workspace-state.js";

export interface ActivityBarProps {
  active: ActivityView;
  onSelect: (view: ActivityView) => void;
  health: "checking" | "ok" | "down";
}

const ACTIVITY_ICONS: Readonly<Record<ActivityView, string>> = Object.freeze({
  tasks: "▤",
  assets: "◈",
  vulns: "⚠",
  reports: "▦",
});

const HEALTH_LABELS: Readonly<Record<ActivityBarProps["health"], string>> = Object.freeze({
  checking: "连接中",
  ok: "后端在线",
  down: "后端不可达",
});

/** 最左侧的竖排活动栏，只放图标，与 VS Code 同构。 */
export function ActivityBar({ active, onSelect, health }: ActivityBarProps) {
  return (
    <nav className="ide-activity" aria-label="侧边栏视图">
      {ACTIVITY_VIEWS.map((view) => (
        <button
          type="button"
          key={view}
          className={`ide-activity-item${view === active ? " is-active" : ""}`}
          aria-pressed={view === active}
          title={ACTIVITY_LABELS[view]}
          onClick={() => onSelect(view)}
        >
          <span className="ide-activity-icon" aria-hidden="true">
            {ACTIVITY_ICONS[view]}
          </span>
          <span className="ide-activity-text">{ACTIVITY_LABELS[view]}</span>
        </button>
      ))}
      <span
        className={`ide-health ide-health-${health}`}
        role="status"
        title={HEALTH_LABELS[health]}
      >
        ●
      </span>
    </nav>
  );
}

export interface SideBarProps {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
}

/** 侧边栏面板容器，负责标题与滚动区域。 */
export function SideBar({ title, children, footer }: SideBarProps) {
  return (
    <aside className="ide-sidebar" aria-label={title}>
      <header className="ide-sidebar-header">
        <span>{title}</span>
      </header>
      <div className="ide-sidebar-body">{children}</div>
      {footer !== undefined && <footer className="ide-sidebar-footer">{footer}</footer>}
    </aside>
  );
}
