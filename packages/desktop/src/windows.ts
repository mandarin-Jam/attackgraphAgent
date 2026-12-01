import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** 窗口尺寸记忆：主窗口 bounds 落盘到 `.attackgraph/window-state.json`。 */

export interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
}

export interface WindowState {
  /** 窗口标识 -> bounds；主窗口使用 `main`。 */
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
