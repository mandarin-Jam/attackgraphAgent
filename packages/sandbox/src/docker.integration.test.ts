import { describe, expect, it } from "vitest";
import { createDockerPort } from "./docker.js";
import { SandboxManager } from "./manager.js";
import { ShellRunner } from "./shell.js";

/**
 * SBX-6: opt-in Docker integration test. Enable with
 * `ATTACKGRAPH_DOCKER_TESTS=1 pnpm vitest run packages/sandbox/src/docker.integration.test.ts`.
 * Uses a local `alpine` image (override with ATTACKGRAPH_DOCKER_IMAGE).
 */

const enabled = process.env.ATTACKGRAPH_DOCKER_TESTS === "1";
const image = process.env.ATTACKGRAPH_DOCKER_IMAGE ?? "alpine:3.20";
const docker = createDockerPort();

describe.skipIf(!enabled)("SBX-6 Docker sandbox integration", () => {
  it("runs a shell command with isolated networking and cleans up", async () => {
    const manager = new SandboxManager({
      docker,
      defaultImage: image,
      networkPolicy: { mode: "none", allowedTargets: [] },
      timeoutMs: 60_000,
    });
    await manager.ensureAvailable();

    const sandbox = await manager.create({
      taskId: `sbx-integration-${Date.now()}`,
      command: ["sleep", "infinity"],
    });

    try {
      await manager.start(sandbox.id);

      const runner = new ShellRunner(docker);
      const result = await runner.run({
        containerId: sandbox.id,
        command: "echo sbx-ok && id -u",
        timeoutMs: 30_000,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("sbx-ok");

      const inspect = (await manager.inspect(sandbox.id)) as unknown as {
        HostConfig?: { NetworkMode?: string; CapDrop?: string[] };
        NetworkSettings?: { Networks?: Record<string, unknown> };
      };
      expect(inspect.HostConfig?.NetworkMode).toBe("none");
      expect(inspect.HostConfig?.CapDrop).toContain("ALL");
      expect(Object.keys(inspect.NetworkSettings?.Networks ?? {})).toEqual(["none"]);

      const offline = await runner.run({
        containerId: sandbox.id,
        command: "wget -q -T 2 -O /dev/null http://example.com || echo blocked",
        timeoutMs: 30_000,
      });
      expect(offline.stdout).toContain("blocked");
    } finally {
      await manager.destroy(sandbox.id);
    }
    expect(manager.list()).toHaveLength(0);
  }, 120_000);
});
