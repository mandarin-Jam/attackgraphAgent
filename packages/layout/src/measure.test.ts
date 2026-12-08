import type { GraphNode } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  CHAR_WIDTH_NARROW,
  CHAR_WIDTH_WIDE,
  layoutNodeText,
  MAX_TITLE_LINES,
  measureNode,
  measureText,
  NODE_HEIGHT,
  NODE_PADDING_X,
  NODE_WIDTH,
  wrapText,
} from "./measure.js";

function node(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id: "N1",
    type: "fact",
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
  it("always returns the same fixed card box", () => {
    const short = layoutNodeText(node());
    const long = layoutNodeText(node({ title: "x".repeat(500), lines: ["a".repeat(500)] }));

    expect(short.width).toBe(NODE_WIDTH);
    expect(short.height).toBe(NODE_HEIGHT);
    expect(long.width).toBe(NODE_WIDTH);
    expect(long.height).toBe(NODE_HEIGHT);
  });

  it("wraps the title and caps it to the card height", () => {
    const layout = layoutNodeText(node({ title: "x".repeat(400) }));

    expect(layout.titleLines).toHaveLength(MAX_TITLE_LINES);
    expect(layout.hiddenTitleLines).toBeGreaterThan(0);
  });

  it("keeps detail lines off the card but reports their count", () => {
    const lines = Array.from({ length: 7 }, (_value, index) => `line ${index}`);
    const layout = layoutNodeText(node({ lines }));

    expect(layout.detailLineCount).toBe(7);
    expect(layout.titleLines.join("")).not.toContain("line 0");
  });

  it("renders ref chips only for communication nodes", () => {
    const communication = layoutNodeText(
      node({ type: "communication", refs: ["alpha/N1", "beta"] }),
    );
    expect(communication.refs).toEqual(["↗ alpha/N1", "↗ beta"]);

    expect(layoutNodeText(node({ refs: ["alpha"] })).refs).toEqual([]);
  });

  it("measureNode returns the same box as layoutNodeText", () => {
    const value = node({ lines: ["one", "two"] });
    expect(measureNode(value)).toEqual({
      width: layoutNodeText(value).width,
      height: layoutNodeText(value).height,
    });
    expect(measureNode(value)).toEqual({ width: NODE_WIDTH, height: NODE_HEIGHT });
    expect(NODE_PADDING_X).toBeGreaterThan(0);
  });
});
