import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * 一个任务一个窗口。
 *
 * 同一个 taskId 只允许一个窗口：再次打开时聚焦已有窗口而不是新建。
 * 关闭窗口只销毁渲染进程，任务在后端继续运行。
 */

export interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
}

export interface WindowState {
  /** taskId -> bounds; the main window uses the key `main`. */
  [key: string]: WindowBounds;
}

export const MAIN_WINDOW_KEY = "main";
export const DEFAULT_WINDOW_BOUNDS: WindowBounds = { width: 1440, height: 900 };
export const WINDOW_STATE_FILE = "window-state.json";

export class WindowStateStore {
  private readonly path: string;
  private cache: WindowState | null = null;

  constructor(metaDir: string) {
    this.path = join(metaDir, WINDOW_STATE_FILE);
  }

  async load(): Promise<WindowState> {
    if (this.cache !== null) return this.cache;
    let next: WindowState;
    try {
      const text = await readFile(this.path, "utf8");
      const parsed = JSON.parse(text) as unknown;
      next =
        parsed !== null && typeof parsed === "object"
          ? (parsed as WindowState)
          : Object.create(null);
    } catch {
      next = Object.create(null) as WindowState;
    }
    this.cache = next;
    return next;
  }

  async boundsFor(key: string): Promise<WindowBounds> {
    const state = await this.load();
    return state[key] ?? DEFAULT_WINDOW_BOUNDS;
  }

  async remember(key: string, bounds: WindowBounds): Promise<void> {
    const state = await this.load();
    state[key] = bounds;
    await writeFile(this.path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  }
}

export interface TaskWindowRegistry {
  has(taskId: string): boolean;
  get(taskId: string): { focus: () => void; isDestroyed: () => boolean } | undefined;
  register(taskId: string, window: { focus: () => void; isDestroyed: () => boolean }): void;
  unregister(taskId: string): void;
  keys(): string[];
}

/** In-memory map plus the rule that one task owns at most one window. */
export function createTaskWindowRegistry(): TaskWindowRegistry {
  const windows = new Map<string, { focus: () => void; isDestroyed: () => boolean }>();
  return {
    has: (taskId) => windows.has(taskId),
    get: (taskId) => windows.get(taskId),
    register: (taskId, window) => {
      windows.set(taskId, window);
    },
    unregister: (taskId) => {
      windows.delete(taskId);
    },
    keys: () => [...windows.keys()],
  };
}

export interface OpenTaskWindowDecision {
  action: "focus" | "create";
  taskId: string;
}

/**
 * Decide whether opening a task should focus an existing window or create one.
 * Destroyed windows count as absent so a crashed renderer can be reopened.
 */
export function decideTaskWindow(
  registry: TaskWindowRegistry,
  taskId: string,
): OpenTaskWindowDecision {
  const existing = registry.get(taskId);
  if (existing !== undefined && !existing.isDestroyed()) {
    return { action: "focus", taskId };
  }
  return { action: "create", taskId };
}
