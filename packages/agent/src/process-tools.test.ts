import { RunContext } from "@openai/agents";
import { describe, expect, it } from "vitest";
import {
  createProcessTools,
  EXEC_TOOL,
  READ_OUTPUT_TOOL,
  STOP_PROCESS_TOOL,
  WRITE_STDIN_TOOL,
} from "./process-tools.js";

describe("process tools", () => {
  it("exposes exec, stdin, read, and stop", async () => {
    const commands: unknown[] = [];
    const tools = createProcessTools({
      start: async (input) => {
        commands.push(input);
        return {
          sessionId: "abc123",
          command: input.command,
          running: true,
          startedAt: "2026-01-01T00:00:00.000Z",
          output: "",
          truncated: false,
        };
      },
      write: async (sessionId, chars) => ({ sessionId, written: chars.length, running: true }),
      read: async (sessionId) => ({
        sessionId,
        running: true,
        output: "ready\n",
        truncated: false,
      }),
      stop: async (sessionId) => ({ sessionId, stopped: true }),
    });

    expect(tools.map((entry) => entry.name)).toEqual([
      EXEC_TOOL,
      WRITE_STDIN_TOOL,
      READ_OUTPUT_TOOL,
      STOP_PROCESS_TOOL,
    ]);
    const context = new RunContext();

    const started = await tools[0]?.invoke(
      context,
      JSON.stringify({ command: "nc -lvnp 9001", background: true }),
    );
    expect(JSON.parse(String(started))).toMatchObject({ sessionId: "abc123", running: true });
    expect(commands).toEqual([{ command: "nc -lvnp 9001", wait: false }]);

    const written = await tools[1]?.invoke(
      context,
      JSON.stringify({ sessionId: "abc123", chars: "id\n" }),
    );
    expect(JSON.parse(String(written))).toMatchObject({ written: 3 });

    const read = await tools[2]?.invoke(context, JSON.stringify({ sessionId: "abc123" }));
    expect(JSON.parse(String(read))).toMatchObject({ output: "ready\n" });

    const stopped = await tools[3]?.invoke(context, JSON.stringify({ sessionId: "abc123" }));
    expect(JSON.parse(String(stopped))).toMatchObject({ stopped: true });
  });
});
