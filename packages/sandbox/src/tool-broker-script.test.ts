import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { TOOL_BROKER_SCRIPT } from "./tool-broker-script.js";

const execFileAsync = promisify(execFile);

let root: string;
let script: string;
let config: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "attackgraph-broker-"));
  script = join(root, "tool-broker.mjs");
  config = join(root, "tools.json");
  await writeFile(script, TOOL_BROKER_SCRIPT, "utf8");
});

function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ATTACKGRAPH_TOOLS_MANIFEST: config,
    ...overrides,
  };
}

async function run(
  args: string[],
  overrides: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(process.execPath, [script, ...args], {
      env: env(overrides),
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? -1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

async function writeTool(scriptBody: string): Promise<string> {
  const path = join(root, "tool.mjs");
  await writeFile(path, scriptBody, "utf8");
  return path;
}

async function writeConfig(tools: unknown[]): Promise<void> {
  await writeFile(config, JSON.stringify({ version: 1, tools }), "utf8");
}

describe("container tool broker", () => {
  it("reports protocol and node when no manifest exists", async () => {
    const result = await run(["manifest"]);
    expect(result.code).toBe(0);
    const manifest = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(manifest).toMatchObject({ protocol: 1, tools: [] });
    expect(manifest.mcpServers).toBeUndefined();
    expect(manifest.mcpTools).toBeUndefined();
    expect(typeof manifest.node).toBe("string");
  });

  it("returns image-declared tools", async () => {
    await writeConfig([
      {
        name: "image_echo",
        description: "echo",
        command: ["node", "/opt/tools/echo.mjs"],
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
      },
    ]);
    const result = await run(["manifest"]);
    expect(result.code).toBe(0);
    const manifest = JSON.parse(result.stdout) as {
      tools: Array<{ name: string; timeoutMs?: number }>;
    };
    expect(manifest.tools.map((tool) => tool.name)).toEqual(["image_echo"]);
  });

  it("rejects manifests that still declare mcpServers", async () => {
    await writeFile(config, JSON.stringify({ version: 1, tools: [], mcpServers: [] }), "utf8");
    const result = await run(["manifest"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("mcpServers");
  });

  it("executes a declared tool with the JSON request/response contract", async () => {
    const tool = await writeTool(`import { readFileSync, writeFileSync } from "node:fs";
const request = JSON.parse(readFileSync(process.argv[2], "utf8"));
writeFileSync(process.argv[3], JSON.stringify({ echo: request.input }), "utf8");
`);
    await writeConfig([
      {
        name: "echo",
        description: "echo",
        command: [process.execPath, tool],
        inputSchema: { type: "object", properties: {} },
      },
    ]);
    const request = join(root, "request.json");
    const response = join(root, "response.json");
    await writeFile(
      request,
      JSON.stringify({ action: "call", tool: "echo", input: { text: "hi" } }),
    );

    const result = await run(["call", "echo", request, response]);
    expect(result.code).toBe(0);
  });

  it("rejects unknown tools with a JSON error response", async () => {
    await writeConfig([]);
    const request = join(root, "request.json");
    const response = join(root, "response.json");
    await writeFile(request, JSON.stringify({ action: "call", tool: "missing", input: {} }));

    const result = await run(["call", "missing", request, response]);
    expect(result.code).toBe(1);
    expect(JSON.parse(await readFile(response, "utf8"))).toMatchObject({
      error: expect.stringContaining("unknown tool"),
    });
  });

  it("rejects manifests whose input schema is not an object schema", async () => {
    await writeConfig([
      {
        name: "bad",
        description: "bad",
        command: ["node", "x.mjs"],
        inputSchema: { type: "string" },
      },
    ]);
    const result = await run(["manifest"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("inputSchema");
  });

  it("terminates tools that exceed their declared timeout", async () => {
    const tool = await writeTool(`await new Promise((resolve) => setTimeout(resolve, 5_000));
`);
    await writeConfig([
      {
        name: "slow",
        description: "slow",
        command: [process.execPath, tool],
        inputSchema: { type: "object", properties: {} },
        timeoutMs: 50,
      },
    ]);
    const request = join(root, "request.json");
    const response = join(root, "response.json");
    await writeFile(request, JSON.stringify({ action: "call", tool: "slow", input: {} }));

    const result = await run(["call", "slow", request, response]);
    expect(result.code).toBe(1);
    expect(JSON.parse(await readFile(response, "utf8"))).toMatchObject({
      error: expect.stringContaining("timed out"),
    });
  });

  it("dispatches a declared tool from a host request file", async () => {
    const tool = await writeTool(`import { readFileSync, writeFileSync } from "node:fs";
const request = JSON.parse(readFileSync(process.argv[2], "utf8"));
writeFileSync(process.argv[3], JSON.stringify({ echo: request.input }), "utf8");
`);
    await writeConfig([
      {
        name: "echo",
        description: "echo",
        command: [process.execPath, tool],
        inputSchema: { type: "object", properties: {} },
      },
    ]);
    const request = join(root, "request.json");
    const response = join(root, "response.json");
    await writeFile(
      request,
      JSON.stringify({ action: "call", tool: "echo", input: { text: "hi" } }),
    );

    const result = await run([request, response]);
    expect(result.code).toBe(0);
    expect(JSON.parse(await readFile(response, "utf8"))).toEqual({ echo: { text: "hi" } });
  });

  it("accepts the toolset image manifest shipped in the repository", async () => {
    const manifestPath = fileURLToPath(
      new URL("../../../docker/toolset/tools.json", import.meta.url),
    );
    const result = await run(["manifest"], { ATTACKGRAPH_TOOLS_MANIFEST: manifestPath });
    expect(result.code).toBe(0);
    const manifest = JSON.parse(result.stdout) as {
      tools: Array<{ name: string; command: string[] }>;
    };
    expect(manifest.tools.map((tool) => tool.name)).toEqual([
      "nmap_scan",
      "ffuf_scan",
      "nuclei_scan",
      "encode_decode",
      "dns_lookup",
    ]);
    for (const tool of manifest.tools) {
      expect(tool.command[0]).toBe("node");
      expect(tool.command[1]).toMatch(/^\/opt\/attackgraph\/agtools\/.+\.mjs$/);
    }
  });

  it("rejects an unsupported action in a host request file", async () => {
    await writeConfig([]);
    const request = join(root, "request.json");
    const response = join(root, "response.json");
    await writeFile(request, JSON.stringify({ action: "unknown", tool: "echo" }));

    const result = await run([request, response]);
    expect(result.code).toBe(1);
    expect(JSON.parse(await readFile(response, "utf8"))).toMatchObject({
      error: expect.stringContaining("unsupported broker action"),
    });
  });
});
