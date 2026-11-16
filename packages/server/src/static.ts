import { createReadStream } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { AttackgraphError } from "@attackgraph/shared";

/**
 * Same-origin static hosting for the built UI. The API router keeps precedence;
 * this module only sees non-`/api` paths and must never expose files outside
 * the configured UI root.
 */

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

export function contentTypeFor(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function cacheControlFor(pathname: string): string {
  return pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
}

function sendNotFound(res: ServerResponse): void {
  res.writeHead(404, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end("not found");
}

/** Reject anything that could escape the UI root before touching the disk. */
function resolveRequestedPath(root: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return undefined;

  const segments = decoded.split("/").filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === "." || segment === "..")) return undefined;

  const candidate = resolve(root, ...segments);
  return candidate === root || candidate.startsWith(`${root}${sep}`) ? candidate : undefined;
}

async function canonicalInside(root: string, candidate: string): Promise<string | undefined> {
  let realRoot: string;
  let realCandidate: string;
  try {
    [realRoot, realCandidate] = await Promise.all([realpath(root), realpath(candidate)]);
  } catch {
    return undefined;
  }
  return realCandidate === realRoot || realCandidate.startsWith(`${realRoot}${sep}`)
    ? realCandidate
    : undefined;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function streamFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  pathname: string,
  size: number,
): void {
  res.writeHead(200, {
    "content-type": contentTypeFor(filePath),
    "content-length": size,
    "cache-control": cacheControlFor(pathname),
    "x-content-type-options": "nosniff",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = createReadStream(filePath);
  stream.on("error", () => {
    if (!res.headersSent) sendNotFound(res);
    else res.destroy();
  });
  stream.pipe(res);
}

/** Validate a UI directory once at startup: it must contain `index.html`. */
export async function assertUiDir(uiDir: string): Promise<string> {
  const root = resolve(uiDir);
  try {
    await access(resolve(root, "index.html"));
  } catch {
    throw new AttackgraphError("VALIDATION_ERROR", "UI 目录无效：缺少 index.html", { uiDir: root });
  }
  return root;
}

/**
 * Serve a static asset or the SPA entry. Returns `true` when a response was
 * written (including 404); unknown non-GET methods are left to the caller.
 */
export async function serveStaticUi(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  pathname: string,
  method: string,
): Promise<boolean> {
  if (method !== "GET" && method !== "HEAD") return false;

  const requested = resolveRequestedPath(root, pathname);
  if (requested === undefined) {
    sendNotFound(res);
    return true;
  }

  if (pathname.endsWith("/")) {
    const indexPath = await canonicalInside(root, resolve(root, "index.html"));
    if (indexPath === undefined) {
      sendNotFound(res);
      return true;
    }
    const info = await stat(indexPath);
    streamFile(req, res, indexPath, pathname, info.size);
    return true;
  }

  if (await isFile(requested)) {
    const real = await canonicalInside(root, requested);
    if (real === undefined) {
      sendNotFound(res);
      return true;
    }
    const info = await stat(real);
    streamFile(req, res, real, pathname, info.size);
    return true;
  }

  // Hashed assets must not silently return HTML; only extensionless paths fall
  // back to the SPA entry (the UI uses hash routing, so this is defensive).
  if (pathname.startsWith("/assets/") || extname(pathname) !== "") {
    sendNotFound(res);
    return true;
  }

  const indexPath = await canonicalInside(root, resolve(root, "index.html"));
  if (indexPath === undefined) {
    sendNotFound(res);
    return true;
  }
  const info = await stat(indexPath);
  streamFile(req, res, indexPath, "/", info.size);
  return true;
}
