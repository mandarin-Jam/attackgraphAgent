import { describe, expect, it } from "vitest";
import { ttydArgs } from "./ttyd.js";

describe("ttydArgs", () => {
  it("binds loopback, a random base path, writable once-mode, and docker exec", () => {
    const args = ttydArgs({
      port: 4567,
      token: "abc123",
      containerId: "container-1",
    });

    expect(args.slice(0, 10)).toEqual([
      "-i",
      "127.0.0.1",
      "-p",
      "4567",
      "-b",
      "/abc123",
      "-W",
      "-o",
      "-t",
      "disableLeaveAlert=true",
    ]);
    expect(args.slice(-5)).toEqual(["docker", "exec", "-it", "container-1", "bash"]);
  });

  it("honours a custom Docker CLI path", () => {
    const args = ttydArgs({
      port: 1,
      token: "t",
      containerId: "c",
      dockerCli: "C:/Docker/docker.exe",
    });
    expect(args.at(-5)).toBe("C:/Docker/docker.exe");
  });
});
