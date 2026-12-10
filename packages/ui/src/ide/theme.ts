import { useCallback, useEffect, useState } from "react";
import { desktopBridge } from "./desktop-bridge.js";

/**
 * 主题模式：浅色 / 深色两档，手动切换并持久化到 localStorage。
 *
 * 渲染端通过 `.ide-shell[data-theme="light|dark"]` 应用变量；
 * 桌面端还会通知主进程同步原生窗口底色，避免白闪。
 */

export type ThemeMode = "light" | "dark";

export const THEME_STORAGE_KEY = "attackgraph:theme";

function readStored(): ThemeMode | null {
  try {
    const value = globalThis.localStorage?.getItem(THEME_STORAGE_KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

/** 首次进入：已保存的优先，否则跟随系统；无法判定时深色。 */
function initialMode(): ThemeMode {
  const stored = readStored();
  if (stored !== null) return stored;
  try {
    return globalThis.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function applyMode(mode: ThemeMode): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = mode;
  root.style.colorScheme = mode;
  desktopBridge()?.setTheme?.(mode);
}

export interface ThemeState {
  mode: ThemeMode;
  toggle: () => void;
  set: (mode: ThemeMode) => void;
}

export function useTheme(): ThemeState {
  const [mode, setMode] = useState<ThemeMode>(initialMode);

  useEffect(() => {
    applyMode(mode);
    try {
      globalThis.localStorage?.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      // 存储不可用时仅保留内存状态。
    }
  }, [mode]);

  const set = useCallback((next: ThemeMode) => setMode(next), []);
  const toggle = useCallback(
    () => setMode((current) => (current === "dark" ? "light" : "dark")),
    [],
  );

  return { mode, toggle, set };
}
