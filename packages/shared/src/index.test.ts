import { describe, expect, it } from "vitest";
import { EDGE_STYLES, EVENT_SCHEMA_VERSION, NODE_STATUSES, NODE_TYPES } from "./index.js";

describe("shared ontology constants", () => {
  it("keeps the frozen event schema version", () => {
    expect(EVENT_SCHEMA_VERSION).toBe(1);
  });

  it("exposes all eleven node types", () => {
    expect(NODE_TYPES).toHaveLength(11);
    expect(new Set(NODE_TYPES).size).toBe(NODE_TYPES.length);
  });

  it("exposes all six process statuses", () => {
    expect(NODE_STATUSES).toHaveLength(6);
    expect(new Set(NODE_STATUSES).size).toBe(NODE_STATUSES.length);
  });

  it("exposes both edge styles", () => {
    expect(EDGE_STYLES).toEqual(["", "dashed"]);
  });
});
