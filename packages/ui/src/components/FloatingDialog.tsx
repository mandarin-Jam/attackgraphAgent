import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/**
 * Non-modal dialog pinned above the page but draggable by its header. There is
 * deliberately no backdrop: the canvas underneath stays visible and usable
 * while the operator edits a note or reads the agent response.
 */

export interface FloatingDialogProps {
  titleId: string;
  className?: string;
  children: ReactNode;
}

interface Position {
  x: number;
  y: number;
}

interface DragState {
  pointerId: number;
  offsetX: number;
  offsetY: number;
}

const MARGIN = 12;
/** Keep at least this much of the title bar reachable when clamping. */
const MIN_VISIBLE_HEIGHT = 48;

function clampPosition(x: number, y: number, width: number, height: number): Position {
  const maxX = Math.max(MARGIN, window.innerWidth - width - MARGIN);
  const maxY = Math.max(MARGIN, window.innerHeight - Math.min(height, MIN_VISIBLE_HEIGHT));
  return {
    x: Math.min(Math.max(MARGIN, x), maxX),
    y: Math.min(Math.max(MARGIN, y), maxY),
  };
}

export function FloatingDialog({ titleId, className, children }: FloatingDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const [position, setPosition] = useState<Position | null>(null);
  const [dragging, setDragging] = useState(false);

  // Measure after layout so the first paint already lands inside the viewport.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const rect = dialog.getBoundingClientRect();
    setPosition(
      clampPosition(
        window.innerWidth - rect.width - 24,
        window.innerHeight * 0.12,
        rect.width,
        rect.height,
      ),
    );
    const onResize = (): void => {
      const current = dialog.getBoundingClientRect();
      setPosition((value) =>
        value === null ? value : clampPosition(value.x, value.y, current.width, current.height),
      );
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const startDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest(".modal-header") === null) return;
    if (target.closest("button, a, input, textarea, select") !== null) return;
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const rect = dialog.getBoundingClientRect();
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
    setDragging(true);
  }, []);

  const moveDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const dialog = dialogRef.current;
    if (drag === null || dialog === null || drag.pointerId !== event.pointerId) return;
    const rect = dialog.getBoundingClientRect();
    setPosition(
      clampPosition(
        event.clientX - drag.offsetX,
        event.clientY - drag.offsetY,
        rect.width,
        rect.height,
      ),
    );
  }, []);

  const endDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    setDragging(false);
  }, []);

  const classes = ["modal", "floating-dialog"];
  if (className !== undefined) classes.push(className);
  if (dragging) classes.push("is-dragging");

  return (
    <div
      ref={dialogRef}
      className={classes.join(" ")}
      role="dialog"
      aria-labelledby={titleId}
      style={{
        left: position === null ? 0 : position.x,
        top: position === null ? 0 : position.y,
        visibility: position === null ? "hidden" : "visible",
      }}
      onPointerDown={startDrag}
      onPointerMove={moveDrag}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      {children}
    </div>
  );
}
