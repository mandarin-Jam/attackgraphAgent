import { describe, expect, it } from "vitest";
import type { GraphNode, GraphProjection } from "@attackgraph/shared";
import {
  canonicalizeAssetName,
  deriveCanvasAssets,
  deriveTaskAssets,
  extractAssetDrafts,
  groupAssetsByKind,
} from "./assets.js";

const AT = "2026-12-01T00:00:00.000Z";

function node(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id: "N1",
    type: "fact",
    status: "success",
    title: "发现服务",
    lines: [],
    refs: [],
    significance: null,
    archived: false,
    ...overrides,
  };
}

function projection(nodes: GraphNode[], chain = "task.root.plan"): GraphProjection {
  return { chain, title: chain, agent: "root", nodes, edges: [], revision: 1 };
}

describe("canonicalizeAssetName", () => {
  it("drops scheme, port and trailing slash for domains", () => {
    expect(canonicalizeAssetName("domain", "https://Example.COM:8443/")).toBe("example.com");
  });

  it("keeps the path for endpoints", () => {
    expect(canonicalizeAssetName("endpoint", "Example.com/API/V1/")).toBe("example.com/api/v1");
  });
});

describe("extractAssetDrafts", () => {
  it("pulls domains and endpoints out of URLs", () => {
    const drafts = extractAssetDrafts(
      node({ lines: ["登录接口 https://api.example.com/v1/auth 返回 200"] }),
    );
    expect(drafts).toContainEqual({
      kind: "domain",
      name: "api.example.com",
      attributes: { url: "https://api.example.com/v1/auth" },
    });
    expect(drafts.some((draft) => draft.kind === "endpoint")).toBe(true);
  });

  it("ignores hypotheses and failures", () => {
    expect(extractAssetDrafts(node({ type: "suspicion", lines: ["a.example.com"] }))).toEqual([]);
    expect(
      extractAssetDrafts(node({ type: "verification", status: "fail", lines: ["a.example.com"] })),
    ).toEqual([]);
  });
});

describe("deriveCanvasAssets", () => {
  it("de-duplicates the same host across nodes", () => {
    const assets = deriveCanvasAssets(
      projection([
        node({ id: "N1", lines: ["example.com 开放 80"] }),
        node({ id: "N2", lines: ["example.com 是 nginx"] }),
      ]),
      { at: AT },
    );
    const domains = assets.filter((asset) => asset.kind === "domain");
    expect(domains).toHaveLength(1);
    expect(domains[0]?.sourceNodes).toEqual(["N1", "N2"]);
  });

  it("marks verification-derived assets as confirmed", () => {
    const assets = deriveCanvasAssets(
      projection([node({ type: "verification", lines: ["https://shop.example.com 可达"] })]),
      { at: AT },
    );
    expect(assets.find((asset) => asset.canonical === "shop.example.com")?.confidence).toBe(
      "confirmed",
    );
  });

  it("skips archived nodes", () => {
    const assets = deriveCanvasAssets(
      projection([node({ lines: ["example.com"], archived: true })]),
      { at: AT },
    );
    expect(assets).toEqual([]);
  });
});

describe("deriveTaskAssets", () => {
  it("merges assets across canvases", () => {
    const assets = deriveTaskAssets(
      [
        projection([node({ lines: ["https://example.com/a"] })], "task.root.plan"),
        projection([node({ lines: ["https://example.com/b"] })], "task.sub1"),
      ],
      { at: AT },
    );
    expect(assets.filter((asset) => asset.kind === "domain")).toHaveLength(1);
    expect(assets.filter((asset) => asset.kind === "endpoint").length).toBeGreaterThanOrEqual(2);
  });
});

describe("groupAssetsByKind", () => {
  it("returns every kind bucket", () => {
    const grouped = groupAssetsByKind([]);
    expect(Object.keys(grouped).sort()).toEqual([
      "credential",
      "domain",
      "endpoint",
      "host",
      "service",
      "tech_stack",
    ]);
  });
});
