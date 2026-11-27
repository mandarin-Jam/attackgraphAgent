import { describe, expect, it } from "vitest";
import { parseToolCatalog } from "./tool-catalog.js";

const base = {
  version: 1,
  tools: [
    {
      name: "nmap",
      description: "端口与服务扫描",
    },
  ],
};

describe("parseToolCatalog", () => {
  it("accepts and normalizes a valid catalog", () => {
    const catalog = parseToolCatalog(base);
    expect(catalog.version).toBe(1);
    expect(catalog.tools).toEqual(base.tools);
  });

  it("allows CLI names", () => {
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
  });

});
