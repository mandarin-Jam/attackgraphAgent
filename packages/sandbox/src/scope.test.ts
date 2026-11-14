import { describe, expect, it } from "vitest";
import { MemoryAuditLog } from "./audit.js";
import {
  assertNetworkMode,
  networkPolicyFor,
  normalizeHost,
  ScopeGuard,
  TargetScope,
  targetHost,
} from "./scope.js";

describe("target parsing", () => {
  it("normalizes URLs, bare hosts, ports, case, and trailing dots", () => {
    expect(targetHost("https://Example.COM:8443/path?q=1")).toBe("example.com");
    expect(targetHost("example.com:8080")).toBe("example.com");
    expect(targetHost("Example.COM.")).toBe("example.com");
    expect(targetHost("[::1]:8080")).toBe("::1");
    expect(targetHost("::1")).toBe("::1");
    expect(normalizeHost("[2001:DB8::1]")).toBe("2001:db8::1");
  });

  it("rejects malformed and wildcard request targets", () => {
    expect(targetHost("")).toBeUndefined();
    expect(targetHost("*.example.com")).toBeUndefined();
    expect(targetHost("https://")).toBeUndefined();
    expect(targetHost("exa mple.com")).toBeUndefined();
    expect(targetHost("example.com/path")).toBeUndefined();
  });
});

describe("TargetScope", () => {
  it("matches exact hosts, wildcards, CIDRs, and IPv6", () => {
    const scope = new TargetScope([
      "https://api.example.com/v1",
      "*.example.org",
      "10.0.0.0/24",
      "[2001:db8::1]",
    ]);

    expect(scope.allows("https://api.example.com/other")).toBe(true);
    expect(scope.allows("api.example.com")).toBe(true);
    expect(scope.allows("https://API.EXAMPLE.COM:443/")).toBe(true);
    expect(scope.allows("www.example.org")).toBe(true);
    expect(scope.allows("deep.www.example.org")).toBe(true);
    expect(scope.allows("10.0.0.42")).toBe(true);
    expect(scope.allows("http://10.0.0.7:8080/admin")).toBe(true);
    expect(scope.allows("2001:db8::1")).toBe(true);

    expect(scope.allows("example.com")).toBe(false);
    expect(scope.allows("example.org")).toBe(false);
    expect(scope.allows("evil-example.org")).toBe(false);
    expect(scope.allows("10.0.1.1")).toBe(false);
    expect(scope.allows("2001:db8::2")).toBe(false);
    expect(scope.allows("not a target")).toBe(false);
  });

  it("deduplicates equivalent entries and exposes the configured scope", () => {
    const scope = new TargetScope(["Example.com.", "https://example.com", "example.org"]);
    expect(scope.size).toBe(2);
    expect(scope.targets).toEqual(["Example.com.", "example.org"]);
  });

  it("rejects empty and malformed scopes", () => {
    expect(() => new TargetScope([])).toThrow(/至少包含一个目标/);
    expect(() => new TargetScope([" "])).toThrow(/空项/);
    expect(() => new TargetScope(["10.0.0.0/33"])).toThrow(/CIDR/);
    expect(() => new TargetScope(["*"])).toThrow(/无效/);
    expect(() => new TargetScope(["bad host"])).toThrow(/无效/);
  });

  it("throws a structured error outside the scope", () => {
    const scope = new TargetScope(["example.com"]);
    expect(() => scope.assertAllowed("https://other.example")).toThrow(
      expect.objectContaining({
        code: "VALIDATION_ERROR",
        details: { target: "https://other.example", scope: ["example.com"] },
      }),
    );
  });
});

describe("ScopeGuard", () => {
  it("records allowed and denied decisions", async () => {
    const audit = new MemoryAuditLog();
    const guard = new ScopeGuard(
      new TargetScope(["example.com", "*.example.org"]),
      audit,
      () => new Date("2026-11-14T00:00:00.000Z"),
    );

    await expect(
      guard.check("https://example.com/login", {
        taskId: "task-1",
        agentId: "agent-a",
        action: "browser.visit",
      }),
    ).resolves.toBe("example.com");

    await expect(
      guard.check("https://outside.test/", {
        taskId: "task-1",
        action: "shell.fetch",
        detail: { command: "curl https://outside.test/" },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    expect(audit.entries).toEqual([
      {
        ts: "2026-11-14T00:00:00.000Z",
        taskId: "task-1",
        agentId: "agent-a",
        action: "browser.visit",
        target: "https://example.com/login",
        outcome: "allowed",
      },
      {
        ts: "2026-11-14T00:00:00.000Z",
        taskId: "task-1",
        action: "shell.fetch",
        target: "https://outside.test/",
        outcome: "denied",
        detail: { command: "curl https://outside.test/" },
      },
    ]);
  });
});

describe("network policy", () => {
  it("derives a policy from the target scope", () => {
    const scope = new TargetScope(["example.com", "*.example.org"]);
    expect(networkPolicyFor(scope)).toEqual({
      mode: "bridge",
      allowedTargets: ["example.com", "*.example.org"],
    });
    expect(networkPolicyFor(scope, "none").mode).toBe("none");
  });

  it("rejects host and container network modes", () => {
    expect(assertNetworkMode("bridge")).toBe("bridge");
    expect(() => assertNetworkMode("host")).toThrow(/host/);
    expect(() => assertNetworkMode("container:abc")).toThrow(/host/);
  });
});
