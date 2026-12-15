import { describe, expect, it } from "vitest";
import {
  ChainNameSchema,
  extractNodeRefs,
  NodeIdSchema,
  parseRef,
  RefSchema,
  refTargetsNode,
} from "./refs.js";

describe("chain and node identifiers", () => {
  it("accepts the documented chain charset", () => {
    for (const name of ["levitation", "task-1", "A.b_c", "x"]) {
      expect(ChainNameSchema.safeParse(name).success).toBe(true);
    }
  });

  it("rejects empty, leading punctuation, slashes, and overlong chains", () => {
    for (const name of ["", "-task", ".task", "_task", "a/b", "a".repeat(65)]) {
      expect(ChainNameSchema.safeParse(name).success).toBe(false);
    }
  });

  it("rejects node ids containing whitespace or slashes", () => {
    expect(NodeIdSchema.safeParse("N1").success).toBe(true);
    expect(NodeIdSchema.safeParse("FLAG-2").success).toBe(true);
    expect(NodeIdSchema.safeParse("a b").success).toBe(false);
    expect(NodeIdSchema.safeParse("a/b").success).toBe(false);
    expect(NodeIdSchema.safeParse("").success).toBe(false);
  });
});

describe("cross-task refs", () => {
  it("accepts chain and chain/node forms", () => {
    expect(RefSchema.safeParse("levitation").success).toBe(true);
    expect(RefSchema.safeParse("levitation/V1").success).toBe(true);
    expect(RefSchema.safeParse("levitation/FLAG-2").success).toBe(true);
  });

  it("rejects malformed refs", () => {
    for (const ref of ["", "/V1", "levitation/", "a//b", "a b", "a".repeat(65)]) {
      expect(RefSchema.safeParse(ref).success).toBe(false);
    }
  });

  it("splits chain and optional node", () => {
    expect(parseRef("levitation")).toEqual({ chain: "levitation" });
    expect(parseRef("levitation/V1")).toEqual({ chain: "levitation", node: "V1" });
    expect(refTargetsNode("levitation")).toBe(false);
    expect(refTargetsNode("levitation/V1")).toBe(true);
  });
});

describe("node refs in prose", () => {
  it("finds chain/node mentions and ignores chain-only names", () => {
    const text = "先看 composer/F1，再看 composer/A2；composer 链路整体正常。";
    expect(extractNodeRefs(text)).toEqual(["composer/F1", "composer/A2"]);
  });

  it("trims trailing punctuation and de-duplicates", () => {
    expect(extractNodeRefs("结论见 composer/N3，重述：composer/N3。")).toEqual(["composer/N3"]);
    expect(extractNodeRefs("`composer/N4`")).toEqual(["composer/N4"]);
    expect(extractNodeRefs("已完成（composer/A1），下一步 composer/V2。")).toEqual([
      "composer/A1",
      "composer/V2",
    ]);
  });

  it("leaves non-ref text alone", () => {
    expect(extractNodeRefs("用 Nmap 扫描 /admin 路径，返回 200。")).toEqual([]);
  });
});
