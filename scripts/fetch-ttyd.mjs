/**
 * Fetch the ttyd binary used by the sandbox terminal for the current platform.
 *
 * ttyd ships prebuilt binaries on GitHub (MIT). We deliberately keep it out of
 * git and stage it under packages/desktop/vendor/<platform>-<arch>/.
 */
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const VERSION = "1.7.7";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const assets = {
  "win32-x64": "ttyd.win32.exe",
  "linux-x64": "ttyd.x86_64",
  "linux-arm64": "ttyd.aarch64",
};

const key = `${process.platform}-${process.arch}`;
const asset = assets[key];
if (asset === undefined) {
  console.error(`ttyd has no prebuilt binary for ${key}; install it manually.`);
  process.exit(1);
}

const name = process.platform === "win32" ? "ttyd.exe" : "ttyd";
const target = join(root, "packages", "desktop", "vendor", key, name);
if (existsSync(target)) {
  console.log(`ttyd already present: ${target}`);
  process.exit(0);
}

mkdirSync(dirname(target), { recursive: true });
const url = `https://github.com/tsl0922/ttyd/releases/download/${VERSION}/${asset}`;
console.log(`downloading ${url}`);
const response = await fetch(url, { redirect: "follow" });
if (!response.ok || response.body === null) {
  console.error(`download failed: HTTP ${response.status}`);
  process.exit(1);
}
await pipeline(Readable.fromWeb(response.body), createWriteStream(target));
if (process.platform !== "win32") {
  await import("node:fs/promises").then((fs) => fs.chmod(target, 0o755));
}
console.log(`ttyd installed: ${target}`);
