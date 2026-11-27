import type { GraphEdge, GraphNode, GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { layoutGraph } from "./layout.js";
import { escapeXml, renderSvg } from "./svg.js";
import { STATUS_COLORS, TYPE_ICONS } from "./theme.js";

function node(id: string, overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id,
    type: "fact",
    status: "success",
    title: `node ${id}`,
    lines: [],
    refs: [],
    significance: null,
    archived: false,
    ...overrides,
  };
}

function edge(from: string, to: string, overrides: Partial<GraphEdge> = {}): GraphEdge {
  return { from, to, kind: "success", style: "", ...overrides };
}

function projection(nodes: GraphNode[], edges: GraphEdge[] = [], revision = 3): GraphProjection {
  return {
    chain: "task",
    title: "task",
    agent: "claude",
    nodes,
    edges,
    revision,
  };
}

async function render(graph: GraphProjection): Promise<string> {
  return renderSvg(graph, await layoutGraph(graph));
}

describe("escapeXml", () => {
  it("escapes all XML special characters", () => {
    expect(escapeXml(`<b>&"'`)).toBe("&lt;b&gt;&amp;&quot;&apos;");
  });
});

describe("renderSvg", () => {
  it("emits a deterministic SVG document", async () => {
    const graph = projection(
      [node("N1"), node("N2", { status: "fail" })],
      [edge("N1", "N2", { kind: "fail", })],
    );

    const first = await render(graph);
    const second = await render(graph);

    expect(first).toBe(second);
    expect(first.startsWith("<svg ")).toBe(true);
    expect(first.endsWith("</svg>")).toBe(true);
    expect(first).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(first).toContain("viewBox=");
  });

  it("draws edges before node cards", async () => {
    const svg = await render(projection([node("N1"), node("N2")], [edge("N1", "N2")]));

    expect(svg.indexOf('class="edges"')).toBeGreaterThan(0);
    expect(svg.indexOf('class="edges"')).toBeLessThan(svg.indexOf('class="nodes"'));
  });

  it("renders the type label, status badge, icon, and id for each node", async () => {
    const svg = await render(projection([node("N1", { status: "partial" })]));

    expect(svg).toContain('data-id="N1"');
    expect(svg).toContain('data-type="fact"');
    expect(svg).toContain('data-status="partial"');
    expect(svg).toContain("FACT");
    expect(svg).toContain("PARTIAL");
    expect(svg).toContain(TYPE_ICONS.fact);
    expect(svg).toContain(STATUS_COLORS.partial);
  });

  it("skips archived nodes", async () => {
    const svg = await render(projection([node("N1"), node("N2", { archived: true })]));
    expect(svg).toContain('data-id="N1"');
    expect(svg).not.toContain('data-id="N2"');
  });

  it("escapes node text and titles", async () => {
    const svg = await render(projection([node("N1", { title: `<script>&"'` })]));
    expect(svg).toContain("&lt;script&gt;&amp;&quot;&apos;");
    expect(svg).not.toContain("<script>");
  });

  it("renders communication ref chips", async () => {
    const svg = await render(
      projection([node("C1", { type: "communication", refs: ["alpha/N1"] })]),
    );
    expect(svg).toContain("COMMUNICATION");
    expect(svg).toContain("↗ alpha/N1");
  });

  it("renders the hidden-line marker", async () => {
    const lines = Array.from({ length: 10 }, (_value, index) => `line ${index}`);
    const svg = await render(projection([node("N1", { lines })]));
    expect(svg).toContain("… +4 lines");
  });

  it("renders edges with a direction arrow and no text label", async () => {
    const svg = await render(projection([node("N1"), node("N2")], [edge("N1", "N2")]));
    expect(svg).toContain("marker-end=");
  });

  it("dashes dashed edges", async () => {
    const svg = await render(
      projection([node("N1"), node("N2")], [edge("N1", "N2", { style: "dashed" })]),
    );
    expect(svg).toContain('stroke-dasharray="6 4"');
  });

  it("renders legend, footer, and revision even for an empty graph", async () => {
    const svg = await render(projection([]));
    expect(svg).toContain('class="legend"');
    expect(svg).toContain('class="footer"');
    expect(svg).toContain("revision 3");
    expect(svg).not.toContain("data-id=");
  });
});
