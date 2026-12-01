import { useEffect, useRef } from "react";

export type TaskAction = "pause" | "resume" | "cancel";

export interface ContextMenuItem {
  action: TaskAction;
  label: string;
  disabled: boolean;
}

export interface TaskContextMenuProps {
  x: number;
  y: number;
  items: readonly ContextMenuItem[];
  onSelect: (action: TaskAction) => void;
  onClose: () => void;
}

/**
 * 任务列表的右键菜单。
 *
 * 用绝对定位贴住鼠标位置，并在点击外部、按 Esc、或滚动时关闭。
 * 菜单本身不判断业务状态——哪些项可点由调用方通过 `disabled` 决定。
 */
export function TaskContextMenu({ x, y, items, onSelect, onClose }: TaskContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      // 右键用于"换一个目标再开菜单"，不该被当成点击外部。
      if (event.button === 2) return;
      if (menuRef.current !== null && event.target instanceof Node) {
        if (menuRef.current.contains(event.target)) return;
      }
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    // pointerdown 用冒泡阶段即可：用 capture 会抢在列表项自己的
    // contextmenu 之前关掉刚打开的菜单。
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  // 打开时把焦点放到第一个可用项，避免用 autoFocus（会打乱页面既有焦点顺序）。
  useEffect(() => {
    const target = menuRef.current?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    );
    target?.focus();
  }, []);

  return (
    <div
      className="ide-context-menu"
      ref={menuRef}
      role="menu"
      aria-label="任务操作"
      style={{ left: `${x}px`, top: `${y}px` }}
    >
      {items.map((item) => (
        <button
          type="button"
          key={item.action}
          role="menuitem"
          className="ide-context-menu-item"
          disabled={item.disabled}
          onClick={() => {
            onSelect(item.action);
            onClose();
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

/** 按任务当前状态算出哪些操作可用。 */
export function menuItemsFor(status: string): ContextMenuItem[] {
  return [
    { action: "pause", label: "暂停", disabled: status !== "running" },
    {
      action: "resume",
      label: "恢复",
      disabled: status !== "pending" && status !== "paused",
    },
    {
      action: "cancel",
      label: "取消",
      disabled: status !== "pending" && status !== "running" && status !== "paused",
    },
  ];
}
