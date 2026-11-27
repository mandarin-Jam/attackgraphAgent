import { describe, expect, it } from "vitest";
import {
  EDGE_STYLES,
  EVENT_SCHEMA_VERSION,
  NODE_STATUSES,
  NODE_TYPE_DEFINITIONS,
  NODE_TYPES,
} from "./index.js";

describe("shared ontology constants", () => {
  it("keeps the frozen event schema version", () => {
    expect(EVENT_SCHEMA_VERSION).toBe(1);
  });

  it("exposes all eight node types", () => {
    expect(NODE_TYPES).toHaveLength(8);
    expect(new Set(NODE_TYPES).size).toBe(NODE_TYPES.length);
  });

  it("documents every node type with one canonical definition", () => {
    expect(NODE_TYPE_DEFINITIONS.map((definition) => definition.type)).toEqual([...NODE_TYPES]);
    expect(new Set(NODE_TYPE_DEFINITIONS.map((definition) => definition.label)).size).toBe(
      NODE_TYPE_DEFINITIONS.length,
    );
    expect(NODE_TYPE_DEFINITIONS.find((definition) => definition.type === "note")?.author).toBe(
      "operator",
    );
    expect(
      NODE_TYPE_DEFINITIONS.filter((definition) => definition.author === "agent"),
    ).toHaveLength(7);
  });

  it("exposes all seven process statuses including suspended", () => {
    expect(NODE_STATUSES).toHaveLength(7);
    expect(new Set(NODE_STATUSES).size).toBe(NODE_STATUSES.length);
    expect(NODE_STATUSES).toContain("suspended");
  });

  it("exposes both edge styles", () => {
    expect(EDGE_STYLES).toEqual(["", "dashed"]);
  });
});
