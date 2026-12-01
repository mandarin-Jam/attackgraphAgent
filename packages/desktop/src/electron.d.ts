/**
 * Minimal Electron typings.
 *
 * The real `electron` package downloads a ~100MB binary during install, which
 * fails in offline CI. Only the surface used by `main.ts` is declared here so
 * the desktop package still type-checks; the runtime binary is only needed to
 * actually launch or package the app.
 */

declare module "electron" {
  export interface Rectangle {
    width: number;
    height: number;
    x?: number;
    y?: number;
  }

  export interface WebPreferences {
    contextIsolation?: boolean;
    nodeIntegration?: boolean;
    preload?: string;
  }

  export interface BrowserWindowOptions extends Partial<Rectangle> {
    title?: string;
    webPreferences?: WebPreferences;
  }

  export interface BrowserWindow {
    loadURL(url: string): Promise<void>;
    loadFile(file: string): Promise<void>;
    focus(): void;
    isDestroyed(): boolean;
    getSize(): [number, number];
    getPosition(): [number, number];
    on(event: string, listener: (...args: unknown[]) => void): this;
    once(event: string, listener: (...args: unknown[]) => void): this;
    setTitle(title: string): void;
    show(): void;
  }

  export const BrowserWindow: {
    new (options?: BrowserWindowOptions): BrowserWindow;
    getAllWindows(): BrowserWindow[];
  };

  export interface OpenDialogResult {
    canceled: boolean;
    filePaths: string[];
  }

  export const dialog: {
    showOpenDialog(options: {
      title?: string;
      properties?: string[];
      buttonLabel?: string;
    }): Promise<OpenDialogResult>;
    showMessageBox(options: { message: string; type?: string }): Promise<{ response: number }>;
  };

  export interface MenuItemConstructorOptions {
    label?: string;
    role?: string;
    type?: string;
    accelerator?: string;
    submenu?: MenuItemConstructorOptions[];
    click?: () => void;
  }

  export const Menu: {
    buildFromTemplate(template: MenuItemConstructorOptions[]): unknown;
    setApplicationMenu(menu: unknown): void;
  };

  export const shell: {
    openPath(path: string): Promise<string>;
    openExternal(url: string): Promise<void>;
  };

  export const app: {
    whenReady(): Promise<void>;
    on(event: string, listener: (...args: unknown[]) => void): void;
    quit(): void;
    exit(code?: number): void;
  };
}
