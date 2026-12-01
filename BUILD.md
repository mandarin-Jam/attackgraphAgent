# AttackGraph 构建指南

面向开发者。用户侧说明见 [`USAGE.md`](USAGE.md)。

## 环境准备

- Node.js >= 22.13.0
- `pnpm` 9.15.4（仓库使用 corepack 锁定；若未加入 PATH，统一用 `corepack pnpm ...`）
- Docker（可选，仅集成测试与工具集镜像构建需要）

```bash
corepack pnpm install
```

## 项目结构

```
packages/
  shared/    # 共享类型、本体定义、Zod schema
  core/      # 事件日志、攻击图投影、资产派生
  layout/    # 基于 elkjs 的图布局
  reports/   # 任务总结与漏洞报告渲染
  sandbox/   # Docker 沙箱驱动
  agent/     # Agent 循环、工具调用、多 Agent 协调
  server/    # 任务服务、IPC 桥接、事件总线（EventHub）
  ipc/       # 主进程 / 渲染进程共享的 IPC 契约
  ui/        # React 渲染层（Vite 构建）
  desktop/   # Electron 主进程、preload、打包配置
docker/toolset/   # 工具集镜像定义
fixtures/         # 本地演示靶场
docs/             # 架构与提示词优化说明
scripts/          # 工具集构建 / 发布 / 冒烟脚本
```

构建流程：`tsc -b`（项目引用编译）→ `vite build`（UI）→ `esbuild`（主进程与 preload 打为 CJS）→ `electron-builder`（安装包）。

## 常用命令

```bash
corepack pnpm typecheck        # tsc -b
corepack pnpm test             # vitest run
corepack pnpm lint             # biome check .
corepack pnpm lint:fix         # biome check --write .
corepack pnpm build            # tsc -b + UI 构建
corepack pnpm build:desktop    # tsc -b + UI 构建 + 主进程打包
corepack pnpm package          # 追加 electron-builder，产出安装包
```

> 修改前端后必须同时重建两侧才能生效：`packages/ui` 的 `vite build` 产物会被复制到主进程的 `dist/web`，由自定义 `app://bundle/` 协议加载。

## 本地运行

```bash
corepack pnpm build:desktop
cd packages/desktop
node build.mjs
$exe = (Resolve-Path "../../node_modules/.pnpm/electron@35.7.5/node_modules/electron/dist/electron.exe").Path
Start-Process -FilePath $exe -ArgumentList "."
```

验证无端口监听：

```powershell
Get-NetTCPConnection -State Listen | Where-Object { $_.OwningProcess -eq $pid }
```

## 打包 Windows 安装包

```bash
corepack pnpm package
```

产物输出到 `packages/desktop/release/`：

| 文件                              | 说明                       |
| --------------------------------- | -------------------------- |
| `AttackGraph Setup <version>.exe` | NSIS 安装程序，可直接分发  |
| `win-unpacked/`                   | 免安装目录（需整目录分发） |

### 关键配置

`packages/desktop/electron-builder.yml`：

```yaml
win:
  target: [nsis]
  signAndEditExecutable: false
nsis:
  oneClick: false
  allowToChangeInstallationDirectory: true
```

注意事项：

- **`electronDist`** 指向 `node_modules` 内已解压的 Electron 发行目录，跳过打包时的 Electron 下载。
- **`files` 白名单必须带 `dist/` 前缀**（相对仓库根解析）；漏掉前缀会把仓库内其他 `packages/*/dist` 一起塞进 asar 并报 tsbuildinfo 路径错误。
- **NSIS 目标需要联网**下载 `nsis-3.0.4.1.7z` 与 `nsis-resources-3.4.1.7z`。离线环境可把 `win.target` 改为 `[dir]`，仅产出 `win-unpacked/`。
- **未做代码签名**，SmartScreen 会提示未知发布者。需要签名时配置 `CSC_LINK` 与 `CSC_KEY_PASSWORD` 环境变量，并移除 `signAndEditExecutable: false`。
- **应用图标未设置**，当前使用 Electron 默认图标。放置 `build/icon.ico` 即可替换。
- **`main` 字段**必须与 `files` 中的实际路径一致（当前为 `dist/main.cjs`）。

### pnpm 布局注意

`build.mjs` 调用 electron-builder 时使用 `packages/desktop/node_modules/electron-builder/cli.js`，不要硬编码根 `node_modules/...` 路径——pnpm 的依赖落在 `.pnpm/<name>@<version>_<hash>/` 下，硬编码会在版本变化后失效。

另需注意：删除某个 workspace 包后，`node_modules/.pnpm/node_modules/@<scope>/<name>` 的 junction 可能残留，导致 electron-builder 打包时报 ENOENT。用 `cmd /c rmdir` 移除失效软链。

## 测试

```bash
corepack pnpm test                                    # 全量
corepack pnpm exec vitest run <path>                  # 单个文件
corepack pnpm test:docker                             # Docker 集成测试
```

约定：

- 组件测试需在**首行**加 `// @vitest-environment jsdom`，并在 `afterEach` 中调用 `cleanup()`
- `tsc -b` 必须 0 错误；`biome check` 需 0 error（warning 允许）
- 并行全量运行时个别 UI 测试可能因超时抖动失败，单独重跑可确认

## 工具集镜像

```bash
corepack pnpm build:toolset      # 基于 docker/toolset/Dockerfile 构建
corepack pnpm publish:toolset    # 发布
corepack pnpm test:toolset       # 冒烟测试
```

镜像内置 nmap、ffuf、nuclei、sqlmap、curl 等工具，并固化 nuclei 模板与常用字典，运行期扫描不需要访问 GitHub。

## 本地演示靶场

```bash
corepack pnpm lab:web-ctf        # http://127.0.0.1:8080
```

依赖为零的 Web CTF 靶场，覆盖 robots 枚举、SQL 注入登录绕过、后台命令注入与路径穿越。详见 [`fixtures/web-ctf-lab/README.md`](fixtures/web-ctf-lab/README.md)。

## 架构文档

- [`docs/architecture.md`](docs/architecture.md)：整体架构与数据流
- [`docs/prompt-optimization.md`](docs/prompt-optimization.md)：提示词设计与优化
- [`IMPLEMENTATION.md`](IMPLEMENTATION.md)：实现细节
- [`DESIGN.md`](DESIGN.md)：设计说明
