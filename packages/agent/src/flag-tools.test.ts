import { RunContext } from "@openai/agents";
import { describe, expect, it } from "vitest";
import { CAPTURE_FLAG_TOOL, createFlagTools, type FlagToolPort } from "./flag-tools.js";

describe("capture_flag tool", () => {
  it("forwards the flag, source, evidence, and node id", async () => {
    const calls: unknown[] = [];
    const port: FlagToolPort = {
      capture: async (input) => {
        calls.push(input);
        return {
          captured: true,
          duplicate: false,
          flag: {
            value: input.flag,
            source: input.source,
            captured_at: "2026-11-14T00:00:00.000Z",
          },
          node_id: "FLAG",
        };
      },
    };

    const [tool] = createFlagTools(port);
    expect(tool?.name).toBe(CAPTURE_FLAG_TOOL);
    const result = await tool?.invoke(
      new RunContext(),
      JSON.stringify({
        flag: "POCTF{web}",
        source: "http://lab/admin",
        evidence: "POCTF{web}",
        node_id: "N4",
      }),
    );
    expect(JSON.parse(String(result))).toMatchObject({ captured: true, node_id: "FLAG" });
    expect(calls).toEqual([
      {
        flag: "POCTF{web}",
        source: "http://lab/admin",
        evidence: "POCTF{web}",
        node_id: "N4",
      },
    ]);
  });

  it("rejects a flag containing whitespace before reaching the port", async () => {
    let called = false;
    const [tool] = createFlagTools({
      capture: async () => {
        called = true;
        throw new Error("should not run");
      },
    });
    const result = await tool?.invoke(
      new RunContext(),
      JSON.stringify({ flag: "POCTF{not valid}", source: "x" }),
    );
    expect(String(result)).toContain("error");
    expect(called).toBe(false);
  });
});
