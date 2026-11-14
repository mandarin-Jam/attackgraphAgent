import { AttackgraphError } from "@attackgraph/shared";
import type { AuditEntry, AuditWriter } from "./audit.js";

/**
 * SBX-4: target scope allowlist. Scope entries may be URLs, bare hosts,
 * wildcard suffixes (`*.example.com`), IPv4 CIDRs, or IPv6 addresses.
 * Matching is host-based; paths, schemes, and ports are ignored.
 */

export type ScopeRule =
  | { kind: "host"; host: string; source: string }
  | { kind: "wildcard"; suffix: string; source: string }
  | { kind: "cidr"; network: string; prefix: number; value: number; source: string };

export interface NetworkPolicy {
  /** Docker network mode used for task sandboxes. */
  mode: "none" | "bridge";
  /** Hosts the task is allowed to contact; useful for labels and prompts. */
  allowedTargets: readonly string[];
}

/** Sandboxes must not share the host network or join arbitrary containers. */
export function assertNetworkMode(mode: string): string {
  if (mode === "host" || mode.startsWith("container:")) {
    throw new AttackgraphError("VALIDATION_ERROR", "沙箱不允许使用 host/container 网络模式", {
      mode,
    });
  }
  return mode;
}

export function networkPolicyFor(
  scope: TargetScope,
  mode: "none" | "bridge" = "bridge",
): NetworkPolicy {
  return { mode, allowedTargets: scope.targets };
}

/** Lowercase, strip IPv6 brackets and a trailing DNS dot. */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
}

function ipv4Value(host: string): number | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet > 255) return undefined;
    value = (value * 256 + octet) >>> 0;
  }
  return value;
}

function normalizeCidr(
  value: string,
): { network: string; prefix: number; value: number } | undefined {
  const slash = value.indexOf("/");
  if (slash <= 0) return undefined;
  const network = value.slice(0, slash);
  const prefixText = value.slice(slash + 1);
  if (!/^\d{1,2}$/.test(prefixText)) return undefined;
  const prefix = Number(prefixText);
  const address = ipv4Value(network);
  if (address === undefined || prefix > 32) return undefined;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { network, prefix, value: (address & mask) >>> 0 };
}

/**
 * Extract the host from a request target. Accepts URL strings and bare
 * `host[:port]` values. Wildcards and CIDRs are not valid request targets.
 */
export function targetHost(target: string): string | undefined {
  const raw = target.trim();
  if (raw.length === 0 || raw.startsWith("*.")) return undefined;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      return normalizeHost(new URL(raw).hostname);
    } catch {
      return undefined;
    }
  }

  // Bare IPv6 literals contain several colons; accept the canonical form.
  if (raw.includes(":") && !raw.includes("/") && !raw.includes("[")) {
    const colons = raw.split(":").length - 1;
    if (colons >= 2) return normalizeHost(raw);
  }

  if (/[\s/@]/.test(raw)) return undefined;
  try {
    return normalizeHost(new URL(`http://${raw}`).hostname);
  } catch {
    return undefined;
  }
}

function parseRule(source: string): ScopeRule {
  const raw = source.trim();
  if (raw.length === 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "目标范围不能包含空项");
  }

  if (raw.includes("*") && !raw.startsWith("*.")) {
    throw new AttackgraphError("VALIDATION_ERROR", "无效的通配目标", { target: source });
  }

  if (raw.startsWith("*.")) {
    const suffix = normalizeHost(raw.slice(2));
    if (suffix.length === 0 || suffix.includes("*") || suffix.includes("/")) {
      throw new AttackgraphError("VALIDATION_ERROR", "无效的通配目标", { target: source });
    }
    return { kind: "wildcard", suffix, source: raw };
  }

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  if (!hasScheme && raw.includes("/")) {
    const cidr = normalizeCidr(raw);
    if (cidr === undefined) {
      throw new AttackgraphError("VALIDATION_ERROR", "无效的 CIDR 目标", { target: source });
    }
    return { kind: "cidr", ...cidr, source: raw };
  }

  const host = targetHost(raw);
  if (host === undefined || host.length === 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "无效的目标范围", { target: source });
  }
  return { kind: "host", host, source: raw };
}

function ruleKey(rule: ScopeRule): string {
  switch (rule.kind) {
    case "host":
      return `host:${rule.host}`;
    case "wildcard":
      return `wildcard:${rule.suffix}`;
    case "cidr":
      return `cidr:${rule.network}/${rule.prefix}`;
  }
}

function ruleAllows(rule: ScopeRule, host: string): boolean {
  switch (rule.kind) {
    case "host":
      return rule.host === host;
    case "wildcard":
      return host !== rule.suffix && host.endsWith(`.${rule.suffix}`);
    case "cidr": {
      const address = ipv4Value(host);
      if (address === undefined) return false;
      const mask = rule.prefix === 0 ? 0 : (0xffffffff << (32 - rule.prefix)) >>> 0;
      return (address & mask) >>> 0 === rule.value;
    }
  }
}

export class TargetScope {
  readonly rules: readonly ScopeRule[];
  readonly targets: readonly string[];

  constructor(targets: readonly string[]) {
    if (targets.length === 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "任务必须至少包含一个目标");
    }
    const rules = targets.map(parseRule);
    const seen = new Set<string>();
    this.rules = rules.filter((rule) => {
      const key = ruleKey(rule);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    this.targets = this.rules.map((rule) => rule.source);
  }

  get size(): number {
    return this.rules.length;
  }

  allows(target: string): boolean {
    const host = targetHost(target);
    if (host === undefined) return false;
    return this.rules.some((rule) => ruleAllows(rule, host));
  }

  assertAllowed(target: string): void {
    if (this.allows(target)) return;
    throw new AttackgraphError("VALIDATION_ERROR", "目标不在任务范围内", {
      target,
      scope: this.targets,
    });
  }
}

export interface ScopeCheckContext {
  taskId: string;
  action: string;
  agentId?: string;
  detail?: Record<string, unknown>;
}

/**
 * ScopeGuard combines allowlist checks with the SBX-4 audit trail. It is
 * async because every decision is recorded before the caller proceeds.
 */
export class ScopeGuard {
  constructor(
    readonly scope: TargetScope,
    private readonly audit?: AuditWriter,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Returns the normalized host; throws after recording a denied decision. */
  async check(target: string, context: ScopeCheckContext): Promise<string> {
    const allowed = this.scope.allows(target);
    const host = targetHost(target);
    const entry: AuditEntry = {
      ts: this.now().toISOString(),
      taskId: context.taskId,
      ...(context.agentId === undefined ? {} : { agentId: context.agentId }),
      action: context.action,
      target,
      outcome: allowed ? "allowed" : "denied",
      ...(context.detail === undefined ? {} : { detail: context.detail }),
    };
    await this.audit?.record(entry);

    if (!allowed) {
      throw new AttackgraphError("VALIDATION_ERROR", "目标不在任务范围内", {
        target,
        host: host ?? null,
        scope: this.scope.targets,
        action: context.action,
      });
    }
    return host ?? target;
  }
}
