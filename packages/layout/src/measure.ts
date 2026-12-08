import type { GraphNode } from "@attackgraph/shared";
import type { NodeMeasurement } from "./types.js";

/**
 * Deterministic font metrics (DESIGN §10.1: no real font measurement).
 * Widths are in CSS pixels for a 14px monospace-ish UI font.
 */
export const CHAR_WIDTH_NARROW = 8;
export const CHAR_WIDTH_WIDE = 16;

export const NODE_PADDING_X = 16;
/**
 * Cards are fixed-size so the canvas reads as a uniform grid: the summary is
 * the only text on the card, everything else lives in the detail panel.
 */
export const NODE_WIDTH = 288;
export const NODE_HEIGHT = 152;
export const HEADER_HEIGHT = 34;
export const TITLE_LINE_HEIGHT = 18;
export const BODY_LINE_HEIGHT = 16;
export const BODY_PADDING_Y = 10;
export const NODE_FOOTER_HEIGHT = 20;
export const REF_CHIP_HEIGHT = 18;

export const MAX_TITLE_LINES = 4;
/** Chips rendered on the card; the full ref list stays in the detail panel. */
export const MAX_VISIBLE_REFS = 1;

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
  /** Wrapped title lines shown on the card (the card's only text). */
  titleLines: string[];
  /** Title lines dropped by the display cap. */
  hiddenTitleLines: number;
  /** `↗ chain/node` chips rendered for communication nodes. */
  refs: string[];
  /** Detail lines kept out of the card and rendered in the detail panel. */
  detailLineCount: number;
}

/** Shared by measurement (LAY-2) and the SVG renderer (LAY-5). */
export function layoutNodeText(node: GraphNode): NodeTextLayout {
  const contentWidth = NODE_WIDTH - NODE_PADDING_X * 2;
  const refs = node.type === "communication" ? node.refs.map((ref) => `↗ ${ref}`) : [];

  const wrappedTitle = wrapText(node.title, contentWidth);
  const titleLines = wrappedTitle.slice(0, MAX_TITLE_LINES);

  return {
    width: NODE_WIDTH,
    height: NODE_HEIGHT,
    titleLines,
    hiddenTitleLines: Math.max(0, wrappedTitle.length - titleLines.length),
    refs,
    detailLineCount: node.lines.length,
  };
}

export function measureNode(node: GraphNode): NodeMeasurement {
  const { width, height } = layoutNodeText(node);
  return { width, height };
}
