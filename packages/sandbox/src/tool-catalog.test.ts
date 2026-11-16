import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseToolCatalog } from "./tool-catalog.js";

const base = {
  version: 1,
  tools: [
    {
      name: "nmap",
      description: "端口与服务扫描",
      usage: "nmap -Pn -sT -sV --top-ports 100 <target>",
    },
  ],
};

describe("parseToolCatalog", () => {
  it("accepts and normalizes a valid catalog", () => {
    const catalog = parseToolCatalog(base);
    expect(catalog.version).toBe(1);
    expect(catalog.tools).toEqual(base.tools);
  });

  it("allows CLI names and omits usage when absent", () => {
    const catalog = parseToolCatalog({
      version: 1,
      tools: [{ name: "python3", description: "脚本运行时" }],
    });
    expect(catalog.tools[0]).toEqual({ name: "python3", description: "脚本运行时" });
  });

  it("rejects duplicate or malformed names", () => {
    expect(() =>
      parseToolCatalog({
        ...base,
        tools: [base.tools[0], { ...base.tools[0], description: "again" }],
      }),
    ).toThrow(/重复/);
    expect(() =>
      parseToolCatalog({
        ...base,
        tools: [{ ...base.tools[0], name: "bad name" }],
      }),
    ).toThrow(/name/);
  });

  it("rejects unsupported versions and oversized fields", () => {
    expect(() => parseToolCatalog({ ...base, version: 2 })).toThrow(/version/);
    expect(() =>
      parseToolCatalog({
        ...base,
        tools: [{ ...base.tools[0], description: "" }],
      }),
    ).toThrow(/description/);
    expect(() =>
      parseToolCatalog({
        ...base,
        tools: [{ ...base.tools[0], usage: "x".repeat(2001) }],
      }),
    ).toThrow(/usage/);
  });

  it("accepts the catalog shipped in the repository", async () => {
    const path = fileURLToPath(new URL("../../../docker/toolset/tools.json", import.meta.url));
    const catalog = parseToolCatalog(JSON.parse(await readFile(path, "utf8")));
    expect(catalog.tools.map((tool) => tool.name)).toEqual([
      "nmap",
      "ffuf",
      "nuclei",
      "curl",
      "jq",
      "nc",
      "dig",
      "sqlmap",
      "python3",
      "wget",
      "openssl",
    ]);
  });
});
