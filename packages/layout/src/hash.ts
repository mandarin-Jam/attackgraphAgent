import { createHash } from "node:crypto";
import { serializeLayout } from "./cache.js";
import type { LayoutResult } from "./types.js";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Hash used by golden tests and the determinism integration check. */
export function hashLayout(layout: LayoutResult): string {
  return sha256Hex(serializeLayout(layout));
}

export function hashSvg(svg: string): string {
  return sha256Hex(svg);
}
