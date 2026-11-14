import { RunContext } from "@openai/agents";
import { describe, expect, it } from "vitest";
import { createShellTools, FILE_READ_TOOL, SHELL_TOOL } from "./shell-tools.js";

/** SBX-2/AGT-3: the tool layer forwards bounded inputs to the sandbox port. */

describe("sandbox Agent tools", () => {
  it("exposes run_command and read_file and forwards their inputs", async () => {
    const commands: unknown[] = [];
    const files: unknown[] = [];
    const tools = createShellTools({
      run: async (input) => {
        commands.push(input);
        return {
          exitCode: 0,
          stdout: "uid=0(root)",
          stderr: "",
          truncated: false,
          durationMs: 4,
        };
      },
      readFile: async (input) => {
        files.push(input);
        return { path: input.path, size: 5, truncated: false, text: "hello" };
      },
    });
    expect(tools.map((entry) => entry.name)).toEqual([SHELL_TOOL, FILE_READ_TOOL]);

    const context = new RunContext();
    const shell = await tools[0]?.invoke(
      context,
      JSON.stringify({ command: "id", workingDir: "/tmp", timeoutMs: 1000 }),
    );
    expect(JSON.parse(String(shell))).toMatchObject({ exitCode: 0, stdout: "uid=0(root)" });
    expect(commands).toEqual([{ command: "id", workingDir: "/tmp", timeoutMs: 1000 }]);

    const file = await tools[1]?.invoke(context, JSON.stringify({ path: "/tmp/out.txt" }));
    expect(JSON.parse(String(file))).toMatchObject({ path: "/tmp/out.txt", text: "hello" });
    expect(files).toEqual([{ path: "/tmp/out.txt" }]);
  });

  it("omits read_file when the port cannot read files", () => {
    const tools = createShellTools({
      run: async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 0,
      }),
    });
    expect(tools.map((entry) => entry.name)).toEqual([SHELL_TOOL]);
  });
});
