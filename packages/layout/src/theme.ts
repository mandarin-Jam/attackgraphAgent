import type { NodeStatus, NodeType } from "@attackgraph/shared";

/**
 * Browser-safe rendering tokens shared by the SVG renderer and the viewer.
 * Kept out of the layout barrel so the UI does not pull in ELK/Node built-ins.
 */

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
  note: "✎",
});
