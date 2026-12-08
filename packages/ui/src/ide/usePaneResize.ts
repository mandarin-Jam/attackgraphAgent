import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 可拖动分栏尺寸。
 *
 * 左栏用「越大越宽」，右栏（对话区）用「越大越窄」，输出栏用纵向高度；
 * 都以 CSS 变量写回，由布局读取。拖动过程中由调用方关闭过渡，避免跟手延迟。
 */

export interface PaneSizeLimits {
  min: number;
  max: number;
}

export type PaneResizeAxis = "x" | "y";

export interface UsePaneResizeOptions {
  initial: number;
  limits: PaneSizeLimits;
  /** 拖动方向为负：向右拖动让宽度变小（右栏）。 */
  invert?: boolean;
  /** 写回 CSS 变量的名称，例如 `--side-width`。 */
  cssVar: string;
  /** 拖动轴：`x` 横向调宽（默认），`y` 纵向调高（输出栏）。 */
  axis?: PaneResizeAxis;
  /** 目标元素，缺省为 `document.documentElement`。 */
  target?: HTMLElement | null;
}

export interface PaneResizeHandle {
  size: number;
  dragging: boolean;
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
}

export function clampPaneSize(value: number, limits: PaneSizeLimits): number {
  return Math.min(limits.max, Math.max(limits.min, Math.round(value)));
}

export function usePaneResize({
  initial,
  limits,
  invert = false,
  cssVar,
  axis = "x",
  target,
}: UsePaneResizeOptions): PaneResizeHandle {
  const [size, setSize] = useState(() => clampPaneSize(initial, limits));
  const [dragging, setDragging] = useState(false);
  const originRef = useRef({ pointer: 0, size: 0 });

  useEffect(() => {
    const element = target ?? document.documentElement;
    element.style.setProperty(cssVar, `${size}px`);
  }, [cssVar, size, target]);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      originRef.current = { pointer: axis === "y" ? event.clientY : event.clientX, size };
      setDragging(true);
    },
    [axis, size],
  );

  useEffect(() => {
    if (!dragging) return;
    const direction = invert ? -1 : 1;
    const onMove = (event: PointerEvent): void => {
      const pointer = axis === "y" ? event.clientY : event.clientX;
      const delta = (pointer - originRef.current.pointer) * direction;
      setSize(clampPaneSize(originRef.current.size + delta, limits));
    };
    const stop = (): void => setDragging(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [axis, dragging, invert, limits]);

  return { size, dragging, onPointerDown };
}
