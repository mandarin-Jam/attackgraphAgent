import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertUiDir, contentTypeFor, serveStaticUi } from "./static.js";

let root: string;
let server: Server | undefined;
let url: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "attackgraph-static-"));
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "index.html"), '<div id="root"></div>');
  await writeFile(join(root, "assets", "app-abc.js"), "console.log('app');");
});

afterEach(async () => {
  if (server !== undefined) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
  server = undefined;
  await rm(root, { recursive: true, force: true });
});

async function start(): Promise<string> {
  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    void serveStaticUi(req, res, root, pathname, req.method ?? "GET").then(
      (handled) => {
        if (!handled) {
          res.writeHead(405);
          res.end();
        }
      },
      (error: unknown) => {
        res.writeHead(500);
        res.end(error instanceof Error ? error.message : String(error));
      },
    );
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  url = `http://127.0.0.1:${port}`;
  return url;
}

describe("serveStaticUi", () => {
  it("serves the SPA entry and hashed assets from the UI root", async () => {
    await start();

    const index = await fetch(`${url}/`);
    expect(index.status).toBe(200);
    expect(index.headers.get("content-type")).toContain("text/html");
    expect(index.headers.get("cache-control")).toBe("no-cache");
    expect(await index.text()).toContain('id="root"');

    const asset = await fetch(`${url}/assets/app-abc.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("text/javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect(await asset.text()).toBe("console.log('app');");
  });

  it("returns headers without a body for HEAD", async () => {
    await start();
    const response = await fetch(`${url}/assets/app-abc.js`, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("19");
    expect(await response.text()).toBe("");
  });

  it("does not fall back to index.html for missing assets", async () => {
    await start();
    const response = await fetch(`${url}/assets/missing.js`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('id="root"');
  });

  it("rejects traversal and encoded traversal", async () => {
    await start();
    for (const path of ["/../package.json", "/%2e%2e/package.json", "/assets/..%2findex.html"]) {
      const response = await fetch(`${url}${path}`);
      expect(response.status).toBe(404);
    }
  });

  it("maps common extensions to content types", () => {
    expect(contentTypeFor("a.css")).toContain("text/css");
    expect(contentTypeFor("a.svg")).toBe("image/svg+xml");
    expect(contentTypeFor("a.bin")).toBe("application/octet-stream");
  });

  it("accepts a UI directory only when index.html exists", async () => {
    await expect(assertUiDir(root)).resolves.toBe(root);
    const empty = await mkdtemp(join(tmpdir(), "attackgraph-static-empty-"));
    await expect(assertUiDir(empty)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await rm(empty, { recursive: true, force: true });
  });
});
