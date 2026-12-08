import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * Bundle the Electron main process and stage the built UI next to it.
 * `--package` additionally runs electron-builder to produce installers.
 */

const packageDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(packageDir, "..", "..");
const distDir = join(packageDir, "dist");
const uiDist = join(repoRoot, "packages", "ui", "dist", "web");
const packagedUi = join(distDir, "web");

const NODE_ADDON_PLUGIN = {
  name: "external-node-addons",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /\.node$/ }, (args) => ({ path: args.path, external: true }));
  },
};

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

await build({
  absWorkingDir: repoRoot,
  entryPoints: [join(packageDir, "src", "main.ts")],
  outfile: join(distDir, "main.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: [
    "electron",
    // elkjs 的 CJS 分支对 web-worker 做可选 require，主进程用不到布局引擎。
    "web-worker",
  ],
  plugins: [NODE_ADDON_PLUGIN],
  sourcemap: true,
});

// preload 必须单独打包成 CJS：它运行在隔离的渲染上下文里，不能走 ESM。
await build({
  absWorkingDir: repoRoot,
  entryPoints: [join(packageDir, "src", "preload.ts")],
  outfile: join(distDir, "preload.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["electron"],
});

// The renderer loads the prebuilt React bundle over HTTP; copy it in place.
await cp(uiDist, packagedUi, { recursive: true });

// ttyd (Web terminal bridge) ships next to main.cjs as an executable resource.
const ttydName = process.platform === "win32" ? "ttyd.exe" : "ttyd";
const ttydSource = join(packageDir, "vendor", `${process.platform}-${process.arch}`, ttydName);
if (existsSync(ttydSource)) {
  await cp(ttydSource, join(distDir, ttydName));
} else {
  console.warn(`ttyd binary missing: ${ttydSource} (sandbox terminal will be unavailable)`);
}

const entries = await readdir(packagedUi);
if (entries.length === 0) throw new Error("UI 构建产物为空，请先执行 pnpm build");

if (process.argv.includes("--package")) {
  // 用包内的 bin 入口而不是根 node_modules 路径：pnpm 下依赖落在 .pnpm 的哈希目录里，
  // 硬编码路径会在依赖版本变化后失效。
  execFileSync(
    process.execPath,
    [
      join(packageDir, "node_modules", "electron-builder", "cli.js"),
      "--config",
      "electron-builder.yml",
    ],
    { stdio: "inherit", cwd: packageDir },
  );
}

console.log("desktop build done");
