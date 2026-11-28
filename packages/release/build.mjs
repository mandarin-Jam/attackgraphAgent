import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const packageDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(packageDir, "..", "..");
const distDir = join(packageDir, "dist");
const stage = join(distDir, "pkg");
const bundle = join(stage, "dist", "main.cjs");

const NODE_ADDON_PLUGIN = {
  name: "external-node-addons",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /\.node$/ }, (args) => ({
      path: args.path,
      external: true,
    }));
  },
};

async function assertNonEmpty(path, label) {
  let entries;
  try {
    entries = await readdir(path);
  } catch {
    throw new Error(`${label} 不存在: ${path}。请先执行 pnpm build 构建 UI 与各 package。`);
  }
  if (entries.length === 0) throw new Error(`${label} 为空: ${path}`);
}

const rootManifest = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
const version = String(rootManifest.version ?? "0.0.0");

await assertNonEmpty(join(repoRoot, "packages", "ui", "dist", "web"), "UI 构建产物");

await rm(stage, { recursive: true, force: true });
await rm(join(distDir, `attackgraph-${version}.tgz`), { force: true });
await mkdir(join(stage, "dist"), { recursive: true });

await build({
  absWorkingDir: repoRoot,
  entryPoints: [join(packageDir, "src", "main.ts")],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  banner: { js: "#!/usr/bin/env node" },
  charset: "utf8",
  legalComments: "eof",
  logLevel: "info",
  external: ["cpu-features", "bufferutil", "utf-8-validate", "web-worker"],
  plugins: [NODE_ADDON_PLUGIN],
});

await chmod(bundle, 0o755);

await cp(join(repoRoot, "packages", "ui", "dist", "web"), join(stage, "web"), {
  recursive: true,
});
// `attackgraph test` ships the local fixture with the CLI bundle.
await cp(
  join(repoRoot, "fixtures", "web-ctf-lab", "server.mjs"),
  join(stage, "dist", "web-ctf-lab.mjs"),
);
await cp(join(packageDir, "README.md"), join(stage, "README.md"));
await cp(join(repoRoot, "THIRD_PARTY_NOTICES.md"), join(stage, "THIRD_PARTY_NOTICES.md"));

const manifest = {
  name: "attackgraph",
  version,
  description: "图原生的垂直渗透 Agent：本地后端、内置工作台与命令行",
  type: "commonjs",
  bin: { attackgraph: "./dist/main.cjs" },
  files: [
    "dist/main.cjs",
    "dist/web-ctf-lab.mjs",
    "web",
    "README.md",
    "THIRD_PARTY_NOTICES.md",
  ],
  engines: { node: ">=22.13.0" },
  os: ["linux", "darwin", "win32"],
  cpu: ["x64"],
  license: "UNLICENSED",
};
await writeFile(join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

const assetFiles = await readdir(join(stage, "web", "assets"));
if (!assetFiles.some((entry) => entry.endsWith(".js"))) {
  throw new Error("UI 构建产物缺少 assets/*.js");
}

execFileSync("npm", ["pack", "--pack-destination", distDir], {
  cwd: stage,
  stdio: "inherit",
  shell: process.platform === "win32",
});

console.log(`发布包: ${join(distDir, `attackgraph-${version}.tgz`)}`);
