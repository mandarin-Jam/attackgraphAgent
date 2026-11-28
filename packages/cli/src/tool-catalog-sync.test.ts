import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeGlobalConfig } from "./config.js";
import { syncToolCatalog } from "./tool-catalog-sync.js";

const catalog = JSON.stringify({
  version: 1,
  tools: [{ name: "nmap", description: "端口扫描" }],
});

let dir: string;
let configDir: string;
let images: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-tools-sync-"));
  configDir = join(dir, "config");
  images = [];
  await writeGlobalConfig(join(configDir, "config.yaml"), {
    sandbox: { image: "example/toolset:1" },
  });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function readImage(image: string): Promise<string> {
  images.push(image);
  return Promise.resolve(catalog);
}

describe("syncToolCatalog", () => {
  it("exports the image catalog into the config directory", async () => {
    const result = await syncToolCatalog({ configDir, readImageCatalog: readImage });

    expect(result).toMatchObject({
      image: "example/toolset:1",
      tools: 1,
      toolsFile: join(configDir, "tools.json"),
    });
    expect(images).toEqual(["example/toolset:1"]);
    await expect(readFile(result.toolsFile, "utf8")).resolves.toContain('"nmap"');
  });

  it("does not overwrite an existing catalog without --force", async () => {
    await syncToolCatalog({ configDir, readImageCatalog: readImage });
    await expect(syncToolCatalog({ configDir, readImageCatalog: readImage })).rejects.toThrow(
      /已存在/,
    );
  });

  it("overwrites an existing catalog with force", async () => {
    await syncToolCatalog({ configDir, readImageCatalog: readImage });
    await expect(
      syncToolCatalog({ configDir, readImageCatalog: readImage, force: true }),
    ).resolves.toMatchObject({ tools: 1 });
  });

  it("rejects an invalid image catalog", async () => {
    await expect(
      syncToolCatalog({
        configDir,
        readImageCatalog: async () => "{not json",
      }),
    ).rejects.toThrow(/不是有效 JSON/);
  });

  it("honors an explicit image override", async () => {
    const result = await syncToolCatalog({
      configDir,
      image: "custom/toolset:9",
      readImageCatalog: readImage,
    });
    expect(result.image).toBe("custom/toolset:9");
    expect(images).toEqual(["custom/toolset:9"]);
  });
});
