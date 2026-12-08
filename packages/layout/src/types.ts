import type { GraphNode } from "@attackgraph/shared";

export interface LayoutPoint {
  x: number;
  y: number;
}

export interface LayoutNodeBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutEdgeSection {
  start: LayoutPoint;
  end: LayoutPoint;
  bends: LayoutPoint[];
}

export interface LayoutEdgeRoute {
  id: string;
  from: string;
  to: string;
  sections: LayoutEdgeSection[];
}

/** Derived data for one graph revision; cached as `layout/<chain>.json`. */
export interface LayoutResult {
  chain: string;
  revision: number;
  /** Structural fingerprint; text/status changes do not alter it. */
  fingerprint: string;
  width: number;
  height: number;
  nodes: LayoutNodeBox[];
  edges: LayoutEdgeRoute[];
}

export interface NodeMeasurement {
  width: number;
  height: number;
}

export type NodeMeasurer = (node: GraphNode) => NodeMeasurement;

export interface LayoutOptions {
  /** Override node measurement (defaults to the deterministic width table). */
  measure?: NodeMeasurer;
  /** Additional ELK layout options; merged over the frozen defaults. */
  layoutOptions?: Readonly<Record<string, string>>;
  /** Default true: pack connected components as a horizontal forest. */
  forest?: boolean;
}

export type LayoutStrategy = "cached" | "incremental" | "full";

export interface IncrementalLayoutResult {
  layout: LayoutResult;
  strategy: LayoutStrategy;
}
