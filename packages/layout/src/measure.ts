import type { GraphNode } from "@attackgraph/shared";
import type { NodeMeasurement } from "./types.js";

/**
 * Deterministic font metrics (DESIGN §10.1: no real font measurement).
 * Widths are in CSS pixels for a 14px monospace-ish UI font.
 */
export const CHAR_WIDTH_NARROW = 8;
export const CHAR_WIDTH_WIDE = 16;

export const NODE_MIN_WIDTH = 220;
export const NODE_MAX_WIDTH = 560;
export const NODE_PADDING_X = 16;
export const HEADER_HEIGHT = 34;
export const TITLE_LINE_HEIGHT = 20;
export const BODY_LINE_HEIGHT = 18;
export const BODY_PADDING_Y = 12;
export const REF_CHIP_HEIGHT = 22;

/** Keep summaries readable without letting a single card dominate the canvas. */
export const MAX_VISIBLE_BODY_LINES = 12;
export const MAX_TITLE_LINES = 4;

function isWideCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

function glyphWidth(char: string): number {
  const codePoint = char.codePointAt(0) ?? 0;
  if (codePoint === 9) return CHAR_WIDTH_NARROW * 4;
  if (codePoint < 0x20 || codePoint === 0x7f) return 0;
  return isWideCodePoint(codePoint) ? CHAR_WIDTH_WIDE : CHAR_WIDTH_NARROW;
}

/** Width of one unwrapped line under the fixed width table. */
export function measureText(text: string): number {
  let width = 0;
  for (const char of text) width += glyphWidth(char);
  return width;
}

/** Greedy deterministic wrapping; long tokens break at code-point boundaries. */
export function wrapText(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [text];

  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;
  let lastSpace = -1;

  const flush = (next: string): void => {
    lines.push(current);
    current = next;
    currentWidth = measureText(next);
    lastSpace = next.includes(" ") ? next.lastIndexOf(" ") : -1;
  };

  for (const char of text) {
    const width = glyphWidth(char);

    if (currentWidth + width > maxWidth && current.length > 0) {
      if (char !== " " && lastSpace > 0) {
        const tail = current.slice(lastSpace + 1);
        flush(tail);
      } else {
        flush("");
      }
    }

    if (char === " ") lastSpace = current.length;
    current += char;
    currentWidth += width;
  }

  if (current.length > 0 || lines.length === 0) {
    lines.push(current);
  }

  return lines;
}

export interface NodeTextLayout extends NodeMeasurement {
  titleLines: string[];
  bodyLines: string[];
  /** Number of wrapped body lines omitted by the display cap. */
  hiddenBodyLines: number;
  /** `↗ chain/node` chips rendered for communication nodes. */
  refs: string[];
}

/** Shared by measurement (LAY-2) and the SVG renderer (LAY-5). */
export function layoutNodeText(node: GraphNode): NodeTextLayout {
  const refs = node.type === "communication" ? node.refs.map((ref) => `↗ ${ref}`) : [];

  let widest = measureText(node.title);
  for (const line of node.lines) widest = Math.max(widest, measureText(line));
  for (const ref of refs) widest = Math.max(widest, measureText(ref));

  const width = Math.min(NODE_MAX_WIDTH, Math.max(NODE_MIN_WIDTH, widest + NODE_PADDING_X * 2));
  const contentWidth = width - NODE_PADDING_X * 2;

  const titleLines = wrapText(node.title, contentWidth).slice(0, MAX_TITLE_LINES);

  const wrappedBody: string[] = [];
  for (const line of node.lines) {
    wrappedBody.push(...wrapText(line, contentWidth));
  }
  const bodyLines = wrappedBody.slice(0, MAX_VISIBLE_BODY_LINES);
  const hiddenBodyLines = Math.max(0, wrappedBody.length - bodyLines.length);

  const refsHeight = refs.length === 0 ? 0 : 8 + refs.length * REF_CHIP_HEIGHT;
  const height =
    HEADER_HEIGHT +
    BODY_PADDING_Y * 2 +
    titleLines.length * TITLE_LINE_HEIGHT +
    (bodyLines.length + (hiddenBodyLines > 0 ? 1 : 0)) * BODY_LINE_HEIGHT +
    refsHeight;

  return {
    width,
    height: Math.max(height, HEADER_HEIGHT + BODY_PADDING_Y * 2 + TITLE_LINE_HEIGHT),
    titleLines,
    bodyLines,
    hiddenBodyLines,
    refs,
  };
}

export function measureNode(node: GraphNode): NodeMeasurement {
  const { width, height } = layoutNodeText(node);
  return { width, height };
}
