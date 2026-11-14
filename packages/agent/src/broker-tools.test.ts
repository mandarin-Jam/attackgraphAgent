import type { BrokerToolDescriptor } from "@attackgraph/sandbox";
import { RunContext } from "@openai/agents";
import { describe, expect, it } from "vitest";
import { createBrokerTools } from "./broker-tools.js";

type InvokableTool = {
  name: string;
  invoke: (context: RunContext, input: string) => Promise<unknown>;
};

const descriptor: BrokerToolDescriptor = {
  name: "image_echo",
  description: "Echo input through the container tool broker.",
  command: ["node", "/opt/tools/echo.mjs"],
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
  },
};

describe("createBrokerTools", () => {
  it("exposes image-declared tools and forwards parsed input", async () => {
    const calls: Array<{ name: string; input: unknown }> = [];
    const tools = createBrokerTools(
      {
        callBrokerTool: async (name, input) => {
          calls.push({ name, input });
          return { echo: input };
        },
      },
      [descriptor],
    );

    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe("image_echo");
    const result = await (tools[0] as unknown as InvokableTool).invoke(
      new RunContext(),
      JSON.stringify({ text: "hello" }),
    );
    expect(JSON.parse(String(result))).toEqual({ echo: { text: "hello" } });
    expect(calls).toEqual([{ name: "image_echo", input: { text: "hello" } }]);
  });

  it("rejects names that collide with built-in tools", () => {
    expect(() =>
      createBrokerTools(
        { callBrokerTool: async () => ({}) },
        [{ ...descriptor, name: "http_request" }],
        { reservedNames: ["http_request"] },
      ),
    ).toThrow(/重名/);
  });

  it("rejects duplicate and malformed names", () => {
    const port = { callBrokerTool: async () => ({}) };
    expect(() =>
      createBrokerTools(port, [descriptor, { ...descriptor, description: "again" }]),
    ).toThrow(/重复/);
    expect(() => createBrokerTools(port, [{ ...descriptor, name: "Bad-Tool" }])).toThrow(/非法/);
  });
});
