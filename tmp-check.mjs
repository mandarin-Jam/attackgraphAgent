import fs from "node:fs";

const p = "packages/desktop/src/main.ts";
let t = fs.readFileSync(p, "utf8");

const startMarker = "/** Open (or focus) the window that shows one task. */";
const endMarker = "/** 把菜单动作发给当前聚焦的窗口；没有窗口时退回主窗口。 */";
const start = t.indexOf(startMarker);
const end = t.indexOf(endMarker);
if (start === -1 || end === -1 || end < start) throw new Error("markers not found");
t = t.slice(0, start) + t.slice(end);

t = t.replace(
  /import \{\n {2}createTaskWindowRegistry,\n {2}DEFAULT_WINDOW_BOUNDS,\n {2}decideTaskWindow,\n {2}MAIN_WINDOW_KEY,\n {2}WindowStateStore,\n\} from "\.\/windows\.js";/,
  'import { DEFAULT_WINDOW_BOUNDS, MAIN_WINDOW_KEY, WindowStateStore } from "./windows.js";',
);
t = t.replace("const taskWindows = createTaskWindowRegistry();\n", "");
t = t.replace(/ \* - 一个任务一个窗口；重复打开同一任务只聚焦已有窗口。\n/, "");

fs.writeFileSync(p, t, "utf8");
console.log("done");
