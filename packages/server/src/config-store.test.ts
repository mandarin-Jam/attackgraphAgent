import type { GlobalConfig } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { applyConfigUpdate, toConfigView } from "./config-store.js";

describe("toConfigView", () => {
  it("omits the mcp block when there are no servers", () => {
    expect(toConfigView({}, "/c")).not.toHaveProperty("mcp");
    expect(toConfigView({ mcp: { servers: [] } }, "/c")).not.toHaveProperty("mcp");
  });

  it("returns configured MCP servers verbatim", () => {
    const servers = [{ name: "files", command: "npx", args: ["server"] }];
    expect(toConfigView({ mcp: { servers } }, "/c")).toMatchObject({ mcp: { servers } });
  });
});

describe("applyConfigUpdate mcp", () => {
  const base: GlobalConfig = { mcp: { servers: [{ name: "old", command: "a" }] } };

  it("keeps the existing block when mcp is omitted", () => {
    expect(applyConfigUpdate(base, {})).toEqual(base);
  });

  it("replaces the whole list", () => {
    const next = applyConfigUpdate(base, {
      mcp: { servers: [{ name: "new", url: "https://m/x" }] },
    });
    expect(next.mcp?.servers).toEqual([{ name: "new", url: "https://m/x" }]);
  });

  it("clears the block with an empty list", () => {
    expect(applyConfigUpdate(base, { mcp: { servers: [] } })).not.toHaveProperty("mcp");
  });
});
