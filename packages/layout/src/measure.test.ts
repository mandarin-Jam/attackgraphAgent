import type { GraphNode } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  BODY_LINE_HEIGHT,
  CHAR_WIDTH_NARROW,
  CHAR_WIDTH_WIDE,
  HEADER_HEIGHT,
  layoutNodeText,
  measureNode,
  measureText,
  NODE_MAX_WIDTH,
  NODE_MIN_WIDTH,
  NODE_PADDING_X,
  wrapText,
} from "./measure.js";

function node(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id: "N1",
    type: "observation",
    status: "success",
    title: "short",
    lines: [],
    refs: [],
    significance: null,
    archived: false,
    ...overrides,
  };
}

describe("measureText", () => {
  it("uses the narrow width for ASCII and wide width for CJK", () => {
    expect(measureText("abc")).toBe(3 * CHAR_WIDTH_NARROW);
    expect(measureText("中文")).toBe(2 * CHAR_WIDTH_WIDE);
  });

  it("expands tabs and ignores control characters", () => {
    expect(measureText("\t")).toBe(4 * CHAR_WIDTH_NARROW);
    expect(measureText("a\u0000b")).toBe(2 * CHAR_WIDTH_NARROW);
  });
});

describe("wrapText", () => {
  it("keeps short text on one line", () => {
    expect(wrapText("hello", 100)).toEqual(["hello"]);
  });

  it("breaks at spaces when possible", () => {
    expect(wrapText("alpha beta gamma", 90)).toEqual(["alpha beta ", "gamma"]);
  });

  it("breaks long tokens at code-point boundaries", () => {
    expect(wrapText("aaaaaaaaaa", 24)).toEqual(["aaa", "aaa", "aaa", "a"]);
  });

  it("counts wide characters correctly", () => {
    expect(wrapText("中中中", 32)).toEqual(["中中", "中"]);
  });

  it("is deterministic", () => {
    const text = "the quick brown fox jumps over the lazy dog";
    expect(wrapText(text, 60)).toEqual(wrapText(text, 60));
  });
});

describe("layoutNodeText", () => {
  it("applies the minimum width and a single title line", () => {
    const layout = layoutNodeText(node());
    expect(layout.width).toBe(NODE_MIN_WIDTH);
    expect(layout.height).toBe(HEADER_HEIGHT + 24 + 20);
    expect(layout.titleLines).toEqual(["short"]);
    expect(layout.bodyLines).toEqual([]);
  });

  it("grows the width with content up to the maximum", () => {
    const medium = layoutNodeText(node({ title: "x".repeat(30) }));
    expect(medium.width).toBe(30 * CHAR_WIDTH_NARROW + NODE_PADDING_X * 2);

    const huge = layoutNodeText(node({ title: "x".repeat(500) }));
    expect(huge.width).toBe(NODE_MAX_WIDTH);
  });

  it("wraps the title and counts wrapped body lines", () => {
    const layout = layoutNodeText(node({ title: "x".repeat(60), lines: ["y".repeat(60), "z"] }));
    expect(layout.titleLines.length).toBeGreaterThan(1);
    expect(layout.bodyLines.length).toBeGreaterThanOrEqual(3);
  });

  it("caps visible body lines and reports the hidden count", () => {
    const lines = Array.from({ length: 10 }, (_value, index) => `line ${index}`);
    const layout = layoutNodeText(node({ lines }));

    expect(layout.bodyLines).toHaveLength(6);
    expect(layout.hiddenBodyLines).toBe(4);
    expect(layout.height).toBe(HEADER_HEIGHT + 24 + 20 + (6 + 1) * BODY_LINE_HEIGHT);
  });

  it("renders ref chips only for communication nodes", () => {
    const communication = layoutNodeText(
      node({ type: "communication", refs: ["alpha/N1", "beta"] }),
    );
    expect(communication.refs).toEqual(["↗ alpha/N1", "↗ beta"]);
    expect(communication.height).toBeGreaterThan(layoutNodeText(node()).height);

    expect(layoutNodeText(node({ refs: ["alpha"] })).refs).toEqual([]);
  });

  it("measureNode returns the same box as layoutNodeText", () => {
    const value = node({ lines: ["one", "two"] });
    expect(measureNode(value)).toEqual({
      width: layoutNodeText(value).width,
      height: layoutNodeText(value).height,
    });
  });
});
