import type { ReactNode } from "react";
import {
  SIDE_SECTION_LABELS,
  type SideCollapseState,
  type SideSection,
  sectionFlex,
} from "./workspace-state.js";

export interface SideSectionProps {
  section: SideSection;
  collapsed: boolean;
  state: SideCollapseState;
  onToggle: (section: SideSection) => void;
  /** 折叠时也要显示的摘要，例如任务数量。 */
  badge?: string | number | undefined;
  /** 标题行右侧的配置入口；不传则不渲染齿轮按钮。 */
  onConfigure?: (() => void) | undefined;
  configureLabel?: string | undefined;
  children: ReactNode;
  footer?: ReactNode;
}

/**
 * 左侧栏的一个纵向分区：标题条可点击折叠，展开时按权重瓜分剩余高度。
 *
 * 折叠态不渲染内容，因此内部滚动位置会丢失——这是可接受的，
 * 因为折叠通常意味着"暂时不看这一块"。
 */
export function SideSectionPane({
  section,
  collapsed,
  state,
  onToggle,
  badge,
  onConfigure,
  configureLabel,
  children,
  footer,
}: SideSectionProps) {
  const label = SIDE_SECTION_LABELS[section];
  return (
    <section
      className={`ide-section${collapsed ? " is-collapsed" : ""}`}
      style={collapsed ? undefined : { flex: `${sectionFlex(state, section)} 1 0` }}
      aria-label={label}
    >
      <div className="ide-section-headrow">
        <button
          type="button"
          className="ide-section-header"
          aria-expanded={!collapsed}
          onClick={() => onToggle(section)}
          title={collapsed ? `展开${label}` : `收起${label}`}
        >
          <span className="ide-section-caret" aria-hidden="true">
            {collapsed ? "▸" : "▾"}
          </span>
          <span className="ide-section-title">{label}</span>
          {badge !== undefined && badge !== "" && (
            <span className="ide-section-badge">{badge}</span>
          )}
        </button>
        {onConfigure !== undefined && (
          <button
            type="button"
            className="ide-section-config"
            title={configureLabel ?? `配置${label}`}
            aria-label={configureLabel ?? `配置${label}`}
            onClick={onConfigure}
          >
            ⚙
          </button>
        )}
      </div>
      {!collapsed && <div className="ide-section-body">{children}</div>}
      {!collapsed && footer !== undefined && (
        <footer className="ide-section-footer">{footer}</footer>
      )}
    </section>
  );
}
