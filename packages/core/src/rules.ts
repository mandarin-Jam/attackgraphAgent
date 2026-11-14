import {
  AttackgraphError,
  formatZodError,
  MAX_MATCH_INPUT_LENGTH,
  MAX_RULE_DESCRIPTION_LENGTH,
  MAX_RULE_MATCH_LENGTH,
  MAX_RULE_TITLE_LENGTH,
  MAX_RULES,
  MAX_RULES_FILE_BYTES,
  MAX_TITLE_LENGTH,
} from "@attackgraph/shared";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { NewEventInput } from "./event-log.js";
import { nextMilestoneNodeId } from "./ids.js";

export const RULE_STATUSES = ["success", "partial", "ready"] as const;

export type RuleStatus = (typeof RULE_STATUSES)[number];

export const RuleStatusSchema = z.enum(RULE_STATUSES);

const RuleIdSchema = z.string().regex(/^[a-z0-9_-]{1,40}$/);

const DEFAULT_TITLE_TEMPLATE = "{kind}: {match}";

/** One human-authored significance rule (DESIGN §9.3). */
export const RuleDefinitionSchema = z.strictObject({
  id: RuleIdSchema,
  description: z.string().max(MAX_RULE_DESCRIPTION_LENGTH).optional(),
  match: z.string().min(1).max(MAX_RULE_MATCH_LENGTH),
  flags: z
    .string()
    .regex(/^[ims]*$/)
    .default(""),
  kind: RuleIdSchema,
  title: z.string().max(MAX_RULE_TITLE_LENGTH).optional(),
  status: RuleStatusSchema.default("success"),
  dedupe: z.enum(["match", "none"]).default("match"),
  stop: z.boolean().default(true),
  max_matches: z.number().int().min(1).max(10).default(1),
  /** Legacy field accepted and ignored (DESIGN §9.3). */
  lane: z.string().optional(),
});

export type RuleDefinition = z.infer<typeof RuleDefinitionSchema>;

export const RulesConfigSchema = z.strictObject({
  version: z.literal(1),
  rules: z.array(RuleDefinitionSchema).max(MAX_RULES),
});

export type RulesConfig = z.infer<typeof RulesConfigSchema>;

export interface CompiledRule {
  rule: RuleDefinition;
  regex: RegExp;
}

export interface Ruleset {
  config: RulesConfig;
  rules: readonly CompiledRule[];
}

function rulesError(message: string, details?: Record<string, unknown>): AttackgraphError {
  return new AttackgraphError("RULE_CONFIG_ERROR", message, details);
}

const KNOWN_SIMPLE_PLACEHOLDERS = new Set(["match", "kind", "rule", "lane", "node"]);

function isKnownPlaceholder(key: string): boolean {
  return (
    KNOWN_SIMPLE_PLACEHOLDERS.has(key) ||
    /^g[1-9]$/.test(key) ||
    /^g:[A-Za-z_][A-Za-z0-9_]*$/.test(key)
  );
}

function validateTitleTemplate(ruleId: string, template: string): void {
  const remainder = template.replace(/\{([^{}]*)\}/g, (_whole, key: string) => {
    if (!isKnownPlaceholder(key)) {
      throw rulesError(`rule "${ruleId}" has an unknown placeholder: {${key}}`, {
        rule_id: ruleId,
        placeholder: key,
      });
    }
    return "";
  });

  if (remainder.includes("{") || remainder.includes("}")) {
    throw rulesError(`rule "${ruleId}" has unbalanced braces in title template`, {
      rule_id: ruleId,
    });
  }
}

function compileRegex(rule: RuleDefinition): RegExp {
  try {
    return new RegExp(rule.match, `${rule.flags}g`);
  } catch (error) {
    throw rulesError(`rule "${rule.id}" has an invalid regex: ${(error as Error).message}`, {
      rule_id: rule.id,
    });
  }
}

/** Validate and compile an already-parsed rules object. */
export function parseRuleset(input: unknown): Ruleset {
  const result = RulesConfigSchema.safeParse(input);
  if (!result.success) {
    throw rulesError(formatZodError(result.error), { issues: result.error.issues });
  }

  const config = result.data;
  const seenIds = new Set<string>();
  const rules: CompiledRule[] = [];

  for (const rule of config.rules) {
    if (seenIds.has(rule.id)) {
      throw rulesError(`duplicate rule id: ${rule.id}`, { rule_id: rule.id });
    }
    seenIds.add(rule.id);

    validateTitleTemplate(rule.id, rule.title ?? DEFAULT_TITLE_TEMPLATE);
    rules.push({ rule, regex: compileRegex(rule) });
  }

  return { config, rules };
}

/** Parse and validate `significance.yaml`; enforces the 64 KB file limit. */
export function loadRulesetFromYaml(text: string): Ruleset {
  if (new TextEncoder().encode(text).length > MAX_RULES_FILE_BYTES) {
    throw rulesError(`rules file exceeds ${MAX_RULES_FILE_BYTES} bytes`);
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    throw rulesError(`invalid YAML: ${(error as Error).message}`);
  }

  return parseRuleset(parsed);
}

export interface TemplateContext {
  match: string;
  kind: string;
  ruleId: string;
  nodeId?: string;
  groups: readonly (string | undefined)[];
  namedGroups: Readonly<Record<string, string | undefined>>;
}

/** Render the supported placeholders (DESIGN §9.4). */
export function renderRuleTitle(template: string, context: TemplateContext): string {
  const rendered = template.replace(/\{([^{}]*)\}/g, (_whole, rawKey: string) => {
    switch (rawKey) {
      case "match":
        return context.match;
      case "kind":
        return context.kind;
      case "rule":
        return context.ruleId;
      case "lane":
        return "-";
      case "node":
        return context.nodeId ?? "observation";
      default:
        break;
    }

    if (/^g[1-9]$/.test(rawKey)) {
      return context.groups[Number(rawKey.slice(1)) - 1] ?? "";
    }
    if (rawKey.startsWith("g:")) {
      return context.namedGroups[rawKey.slice(2)] ?? "";
    }

    return `{${rawKey}}`;
  });

  return rendered.slice(0, MAX_TITLE_LENGTH);
}

export interface RuleDetection {
  ruleId: string;
  kind: string;
  status: RuleStatus;
  title: string;
  match: string;
  dedupeKey: string;
}

export interface RuleScanInput {
  /** `node.title + "\n" + node.lines`, or `observe.summary`. */
  text: string;
  /** Triggering node id; omitted for `observe`. */
  nodeId?: string;
}

export interface RuleEvaluationOptions {
  /** Dedupe keys already present in the chain (`kind:match`). */
  existingDedupeKeys?: ReadonlySet<string>;
}

export function ruleDedupeKey(kind: string, match: string): string {
  return `${kind}:${match}`;
}

/** Join node title and lines exactly as the rule scanner expects. */
export function ruleScanText(title: string, lines: readonly string[]): string {
  return [title, ...lines].join("\n");
}

function findMatches(regex: RegExp, text: string, limit: number): RegExpExecArray[] {
  const matches: RegExpExecArray[] = [];
  regex.lastIndex = 0;

  while (matches.length < limit) {
    const match = regex.exec(text);
    if (match === null) break;

    matches.push(match);
    if (match[0].length === 0) {
      regex.lastIndex += 1;
    }
  }

  return matches;
}

/**
 * Evaluate rules in file order against already-truncated scan text
 * (DESIGN §9.5). `stop` is per rule and triggers whenever that rule's regex
 * matched, even if every match was deduplicated.
 */
export function evaluateRules(
  ruleset: Ruleset,
  input: RuleScanInput,
  options: RuleEvaluationOptions = {},
): RuleDetection[] {
  const text = input.text.slice(0, MAX_MATCH_INPUT_LENGTH);
  const seen = new Set(options.existingDedupeKeys ?? []);
  const detections: RuleDetection[] = [];

  for (const { rule, regex } of ruleset.rules) {
    const matches = findMatches(regex, text, rule.max_matches);
    const regexMatched = matches.length > 0;

    for (const match of matches) {
      const value = match[0];
      const key = ruleDedupeKey(rule.kind, value);

      if (rule.dedupe === "match") {
        if (seen.has(key)) continue;
        seen.add(key);
      }

      detections.push({
        ruleId: rule.id,
        kind: rule.kind,
        status: rule.status,
        title: renderRuleTitle(rule.title ?? DEFAULT_TITLE_TEMPLATE, {
          match: value,
          kind: rule.kind,
          ruleId: rule.id,
          ...(input.nodeId === undefined ? {} : { nodeId: input.nodeId }),
          groups: match.slice(1),
          namedGroups: match.groups ?? {},
        }),
        match: value,
        dedupeKey: key,
      });
    }

    if (rule.stop && regexMatched) break;
  }

  return detections;
}

export interface MilestoneEventOptions {
  /** Triggering node; omitted for `observe` (no edge is emitted). */
  triggerNodeId?: string;
  /** All node ids already present in the chain, including archived ones. */
  existingNodeIds: ReadonlySet<string>;
}

/**
 * Turn detections into the atomic batch that `graph_add`/`graph_update`/
 * `graph_observe` append alongside the parent event (DESIGN §9.5).
 */
export function detectionsToEvents(
  detections: readonly RuleDetection[],
  options: MilestoneEventOptions,
): NewEventInput[] {
  const used = new Set(options.existingNodeIds);
  const events: NewEventInput[] = [];

  for (const detection of detections) {
    const id = nextMilestoneNodeId(used, detection.kind);
    used.add(id);

    events.push({
      op: "milestone.add",
      data: {
        title: detection.title,
        status: detection.status,
        significance: {
          kind: detection.kind,
          value: detection.match,
          rule_id: detection.ruleId,
        },
      },
    });

    if (options.triggerNodeId !== undefined) {
      events.push({
        op: "edge.add",
        data: { from: options.triggerNodeId, to: id, kind: "success" },
      });
    }
  }

  return events;
}
