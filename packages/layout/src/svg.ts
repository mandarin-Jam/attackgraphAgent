import type {
  GraphEdge,
  GraphNode,
  GraphProjection,
  NodeStatus,
  NodeType,
} from "@attackgraph/shared";
import {
  BODY_LINE_HEIGHT,
  BODY_PADDING_Y,
  HEADER_HEIGHT,
  layoutNodeText,
  measureText,
  NODE_PADDING_X,
  REF_CHIP_HEIGHT,
  TITLE_LINE_HEIGHT,
} from "./measure.js";
import type { LayoutNodeBox, LayoutPoint, LayoutResult } from "./types.js";

export const STATUS_COLORS: Readonly<Record<NodeStatus, string>> = Object.freeze({
  success: "#39ff14",
  fail: "#ff4040",
  partial: "#ffd60a",
  running: "#4da3ff",
  ready: "#9aa0b0",
  abandoned: "#555566",
});

export const STATUS_LABELS: Readonly<Record<NodeStatus, string>> = Object.freeze({
  success: "SUCCESS",
  fail: "FAIL",
  partial: "PARTIAL",
  running: "RUNNING",
  ready: "READY",
  abandoned: "ABANDONED",
});

export const TYPE_ICONS: Readonly<Record<NodeType, string>> = Object.freeze({
  observation: "◉",
  indicator: "◇",
  asset: "▤",
  action: "▶",
  exploit: "⚡",
  vulnerability: "⚠",
  goal: "◎",
  milestone: "★",
  report: "▣",
  communication: "⇄",
});

const BACKGROUND = "#0a0b0f";
const NODE_FILL = "#10141c";
const NODE_HEADER_FILL = "#161b24";
const NODE_BORDER = "#2a3140";
const TEXT = "#e6e8ee";
const MUTED = "#9aa0b0";
const LABEL_BG = "#0f1218";
const LABEL_BORDER = "#3a4150";

const MARGIN = 24;
const LEGEND_HEIGHT = 40;
const FOOTER_HEIGHT = 36;
const MIN_WIDTH = 640;
const NODE_RADIUS = 8;
const EDGE_LABEL_MAX = 16;

export function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function formatNumber(value: number): string {
  const fixed = value.toFixed(2);
  return fixed.replace(/\.?0+$/, "") || "0";
}

function attrs(values: Readonly<Record<string, string | number>>): string {
  return Object.entries(values)
    .map(
      ([key, value]) =>
        `${key}="${typeof value === "number" ? formatNumber(value) : escapeXml(value)}"`,
    )
    .join(" ");
}

function pointAttr(point: LayoutPoint): string {
  return `${formatNumber(point.x)},${formatNumber(point.y)}`;
}

function truncateLabel(label: string): string {
  const chars = [...label];
  return chars.length > EDGE_LABEL_MAX ? `${chars.slice(0, EDGE_LABEL_MAX).join("")}…` : label;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function intersects(left: Rect, right: Rect): boolean {
  return !(
    left.x + left.width < right.x ||
    right.x + right.width < left.x ||
    left.y + left.height < right.y ||
    right.y + right.height < left.y
  );
}

function routePoints(
  route: LayoutResult["edges"][number],
  source: LayoutNodeBox | undefined,
  target: LayoutNodeBox | undefined,
): LayoutPoint[] {
  const section = route.sections[0];
  if (section !== undefined) {
    return [section.start, ...section.bends, section.end];
  }
  if (source !== undefined && target !== undefined) {
    return [
      { x: source.x + source.width, y: source.y + source.height / 2 },
      { x: target.x, y: target.y + target.height / 2 },
    ];
  }
  return [];
}

function renderLegend(width: number): string {
  const statuses = Object.keys(STATUS_COLORS) as NodeStatus[];
  const parts: string[] = [];
  let x = MARGIN;

  for (const status of statuses) {
    const color = STATUS_COLORS[status];
    parts.push(
      `<g class="legend-item">`,
      `<circle ${attrs({ cx: x + 6, cy: MARGIN + 12, r: 5, fill: color })} />`,
      `<text ${attrs({
        x: x + 17,
        y: MARGIN + 16,
        fill: MUTED,
        "font-size": 11,
        "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
      })}>${escapeXml(STATUS_LABELS[status])}</text>`,
      `</g>`,
    );
    x += 24 + measureText(STATUS_LABELS[status]) * 0.62 + 20;
  }

  parts.push(
    `<text ${attrs({
      x: width - MARGIN,
      y: MARGIN + 16,
      fill: MUTED,
      "font-size": 11,
      "text-anchor": "end",
      "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
    })}>ATTACKGRAPH</text>`,
  );

  return `<g class="legend">${parts.join("")}</g>`;
}

function renderFooter(
  width: number,
  height: number,
  nodes: readonly GraphNode[],
  revision: number,
): string {
  const counts = new Map<NodeStatus, number>();
  for (const node of nodes) {
    counts.set(node.status, (counts.get(node.status) ?? 0) + 1);
  }

  const parts: string[] = [];
  let x = MARGIN;
  for (const status of Object.keys(STATUS_COLORS) as NodeStatus[]) {
    const count = counts.get(status) ?? 0;
    if (count === 0) continue;
    const color = STATUS_COLORS[status];
    const label = `${status} ${count}`;
    const boxWidth = measureText(label) * 0.62 + 16;

    parts.push(
      `<rect ${attrs({
        x,
        y: height - MARGIN - 16,
        width: boxWidth,
        height: 20,
        rx: 10,
        fill: "none",
        stroke: color,
        "stroke-width": 1,
      })} />`,
      `<text ${attrs({
        x: x + boxWidth / 2,
        y: height - MARGIN - 2,
        fill: color,
        "font-size": 10,
        "text-anchor": "middle",
        "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
      })}>${escapeXml(label)}</text>`,
    );
    x += boxWidth + 8;
  }

  parts.push(
    `<text ${attrs({
      x: width - MARGIN,
      y: height - MARGIN - 4,
      fill: MUTED,
      "font-size": 10,
      "text-anchor": "end",
      "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
    })}>revision ${revision}</text>`,
  );

  return `<g class="footer">${parts.join("")}</g>`;
}

function renderNodeHeader(node: GraphNode, box: LayoutNodeBox): string {
  const color = STATUS_COLORS[node.status];
  const badge = STATUS_LABELS[node.status];
  const badgeWidth = measureText(badge) * 0.62 + 16;
  const badgeX = box.x + box.width - 10 - badgeWidth;

  return [
    `<rect ${attrs({
      x: box.x,
      y: box.y,
      width: box.width,
      height: HEADER_HEIGHT,
      rx: NODE_RADIUS,
      fill: NODE_HEADER_FILL,
    })} />`,
    `<rect ${attrs({
      x: box.x,
      y: box.y + HEADER_HEIGHT - 1,
      width: box.width,
      height: 1,
      fill: color,
    })} />`,
    `<text ${attrs({
      x: box.x + 12,
      y: box.y + 22,
      fill: color,
      "font-size": 12,
      "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
    })}>${escapeXml(TYPE_ICONS[node.type])}</text>`,
    `<text ${attrs({
      x: box.x + 29,
      y: box.y + 22,
      fill: color,
      "font-size": 10,
      "letter-spacing": "0.08em",
      "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
    })}>${escapeXml(node.type.toUpperCase())}</text>`,
    `<rect ${attrs({
      x: badgeX,
      y: box.y + 8,
      width: badgeWidth,
      height: 18,
      rx: 9,
      fill: "none",
      stroke: color,
      "stroke-width": 1,
    })} />`,
    `<text ${attrs({
      x: badgeX + badgeWidth / 2,
      y: box.y + 21,
      fill: color,
      "font-size": 9,
      "text-anchor": "middle",
      "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
    })}>${escapeXml(badge)}</text>`,
  ].join("");
}

function renderNode(node: GraphNode, box: LayoutNodeBox): string {
  const textLayout = layoutNodeText(node);
  const color = STATUS_COLORS[node.status];
  const parts: string[] = [
    `<g class="node" data-id="${escapeXml(node.id)}" data-type="${escapeXml(node.type)}" data-status="${escapeXml(node.status)}">`,
    `<rect ${attrs({
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      rx: NODE_RADIUS,
      fill: NODE_FILL,
      stroke: NODE_BORDER,
      "stroke-width": 1,
    })} />`,
    renderNodeHeader(node, box),
  ];

  const textX = box.x + NODE_PADDING_X;
  const textWidth = box.width - NODE_PADDING_X * 2;
  let y = box.y + HEADER_HEIGHT + BODY_PADDING_Y;

  for (const line of textLayout.titleLines) {
    y += TITLE_LINE_HEIGHT;
    parts.push(
      `<text ${attrs({
        x: textX,
        y: y - 5,
        fill: color,
        "font-size": 14,
        "font-weight": 700,
        "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
      })}>${escapeXml(line)}</text>`,
    );
  }

  for (const line of textLayout.bodyLines) {
    y += BODY_LINE_HEIGHT;
    parts.push(
      `<text ${attrs({
        x: textX,
        y: y - 4,
        fill: TEXT,
        "font-size": 12,
        "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
      })}>${escapeXml(line)}</text>`,
    );
  }

  if (textLayout.hiddenBodyLines > 0) {
    y += BODY_LINE_HEIGHT;
    parts.push(
      `<text ${attrs({
        x: textX,
        y: y - 4,
        fill: MUTED,
        "font-size": 11,
        "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
      })}>… +${textLayout.hiddenBodyLines} lines</text>`,
    );
  }

  const refsHeight =
    textLayout.refs.length === 0 ? 0 : 8 + textLayout.refs.length * REF_CHIP_HEIGHT;
  let refY = box.y + box.height - refsHeight;
  for (const ref of textLayout.refs) {
    parts.push(
      `<rect ${attrs({
        x: textX,
        y: refY,
        width: textWidth,
        height: REF_CHIP_HEIGHT - 4,
        rx: 4,
        fill: "none",
        stroke: LABEL_BORDER,
        "stroke-width": 1,
      })} />`,
      `<text ${attrs({
        x: textX + 6,
        y: refY + 13,
        fill: MUTED,
        "font-size": 10,
        "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
      })}>${escapeXml(ref)}</text>`,
    );
    refY += REF_CHIP_HEIGHT;
  }

  parts.push(
    `<text ${attrs({
      x: box.x + box.width - 8,
      y: box.y + box.height - 6,
      fill: MUTED,
      "font-size": 9,
      "text-anchor": "end",
      "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
    })}>${escapeXml(node.id)}</text>`,
    `</g>`,
  );

  return parts.join("");
}

function renderMarker(status: NodeStatus): string {
  const color = STATUS_COLORS[status];
  return `<marker ${attrs({
    id: `arrow-${status}`,
    viewBox: "0 0 10 10",
    refX: 9,
    refY: 5,
    markerWidth: 7,
    markerHeight: 7,
    orient: "auto-start-reverse",
  })}><path ${attrs({ d: "M 0 0 L 10 5 L 0 10 z", fill: color })} /></marker>`;
}

function placeEdgeLabel(
  points: readonly LayoutPoint[],
  label: string,
  nodeRects: readonly Rect[],
  placed: readonly Rect[],
): { rect: Rect; anchor: "start" | "middle" | "end"; textX: number; textY: number } {
  const midIndex = Math.max(0, Math.floor((points.length - 1) / 2));
  const start = points[midIndex] ?? { x: 0, y: 0 };
  const end = points[midIndex + 1] ?? start;
  const mx = (start.x + end.x) / 2;
  const my = (start.y + end.y) / 2;
  const textWidth = measureText(label) * 0.62 + 10;

  const candidates = [
    { dx: 8, dy: -13, anchor: "start" as const },
    { dx: -8, dy: -13, anchor: "end" as const },
    { dx: 0, dy: -18, anchor: "middle" as const },
    { dx: 0, dy: 10, anchor: "middle" as const },
    { dx: 0, dy: -32, anchor: "middle" as const },
  ];

  for (const candidate of candidates) {
    const left =
      candidate.anchor === "start"
        ? mx + candidate.dx
        : candidate.anchor === "end"
          ? mx + candidate.dx - textWidth
          : mx + candidate.dx - textWidth / 2;
    const rect: Rect = { x: left, y: my + candidate.dy, width: textWidth, height: 18 };

    const blocked =
      nodeRects.some((nodeRect) => intersects(rect, nodeRect)) ||
      placed.some((other) => intersects(rect, other));
    if (!blocked) {
      const textX =
        candidate.anchor === "start"
          ? rect.x + 5
          : candidate.anchor === "end"
            ? rect.x + rect.width - 5
            : rect.x + rect.width / 2;
      return { rect, anchor: candidate.anchor, textX, textY: rect.y + 13 };
    }
  }

  const rect: Rect = { x: mx - textWidth / 2, y: my - 52, width: textWidth, height: 18 };
  return { rect, anchor: "middle", textX: mx, textY: rect.y + 13 };
}

function renderEdges(
  projection: GraphProjection,
  layout: LayoutResult,
  nodeById: ReadonlyMap<string, GraphNode>,
  boxById: ReadonlyMap<string, LayoutNodeBox>,
): string {
  const edgeByKey = new Map<string, GraphEdge>();
  for (const edge of projection.edges) {
    edgeByKey.set(`${edge.from}>${edge.to}`, edge);
  }

  const nodeRects: Rect[] = [];
  for (const box of layout.nodes) {
    const node = nodeById.get(box.id);
    if (node === undefined || node.archived) continue;
    nodeRects.push({ x: box.x - 4, y: box.y - 4, width: box.width + 8, height: box.height + 8 });
  }

  const placedLabels: Rect[] = [];
  const parts: string[] = [`<g class="edges">`];

  for (const route of layout.edges) {
    const edge = edgeByKey.get(`${route.from}>${route.to}`);
    if (edge === undefined) continue;

    const points = routePoints(route, boxById.get(route.from), boxById.get(route.to));
    if (points.length < 2) continue;

    const d = points
      .map((value, index) => `${index === 0 ? "M" : "L"} ${pointAttr(value)}`)
      .join(" ");
    const color = STATUS_COLORS[edge.kind];

    parts.push(
      `<path ${attrs({
        d,
        fill: "none",
        stroke: color,
        "stroke-width": 1.5,
        ...(edge.style === "dashed" ? { "stroke-dasharray": "6 4" } : {}),
        "marker-end": `url(#arrow-${edge.kind})`,
      })} />`,
    );

    if (edge.label.length > 0) {
      const label = truncateLabel(edge.label);
      const placed = placeEdgeLabel(points, label, nodeRects, placedLabels);
      placedLabels.push(placed.rect);

      parts.push(
        `<rect ${attrs({
          x: placed.rect.x,
          y: placed.rect.y,
          width: placed.rect.width,
          height: placed.rect.height,
          rx: 4,
          fill: LABEL_BG,
          stroke: LABEL_BORDER,
          "stroke-width": 1,
        })} />`,
        `<text ${attrs({
          x: placed.textX,
          y: placed.textY,
          fill: "#c8cede",
          "font-size": 11,
          "text-anchor": placed.anchor,
          "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
        })}>${escapeXml(label)}</text>`,
      );
    }
  }

  parts.push(`</g>`);
  return parts.join("");
}

/**
 * Deterministic SVG renderer (LAY-5). Edges are emitted before nodes so node
 * cards always sit on top; output depends only on the projection and layout.
 */
export function renderSvg(projection: GraphProjection, layout: LayoutResult): string {
  const nodes = projection.nodes.filter((node) => !node.archived);
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const boxById = new Map(layout.nodes.map((box) => [box.id, box]));

  const width = Math.max(layout.width + MARGIN * 2, MIN_WIDTH);
  const height = MARGIN * 2 + LEGEND_HEIGHT + layout.height + FOOTER_HEIGHT;

  const markers = (Object.keys(STATUS_COLORS) as NodeStatus[])
    .map((status) => renderMarker(status))
    .join("");

  const nodeParts: string[] = [`<g class="nodes">`];
  for (const box of layout.nodes) {
    const node = nodeById.get(box.id);
    if (node === undefined) continue;
    nodeParts.push(renderNode(node, box));
  }
  nodeParts.push(`</g>`);

  return [
    `<svg ${attrs({
      xmlns: "http://www.w3.org/2000/svg",
      width,
      height,
      viewBox: `0 0 ${formatNumber(width)} ${formatNumber(height)}`,
      "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
    })}>`,
    `<defs>${markers}</defs>`,
    `<rect ${attrs({ x: 0, y: 0, width, height, fill: BACKGROUND })} />`,
    renderLegend(width),
    `<g class="graph" ${attrs({ transform: `translate(${MARGIN}, ${MARGIN + LEGEND_HEIGHT})` })}>`,
    renderEdges(projection, layout, nodeById, boxById),
    nodeParts.join(""),
    `</g>`,
    renderFooter(width, height, nodes, projection.revision),
    `</svg>`,
  ].join("");
}
