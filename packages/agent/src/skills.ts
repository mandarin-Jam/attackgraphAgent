import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AttackgraphError } from "@attackgraph/shared";
import { parse } from "yaml";
import { z } from "zod";

/**
 * Repo-backed skill packs. A skill is a `SKILL.md` file with YAML frontmatter:
 * the catalog (name/description) is visible to the root agent, while the body
 * is injected only into the spawned subagent's system prompt.
 */

export const SKILL_FILE = "SKILL.md";
const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const SkillFrontmatterSchema = z.strictObject({
  name: z.string().regex(SKILL_NAME_PATTERN, "技能名必须为小写字母、数字或连字符"),
  description: z.string().trim().min(1).max(500),
  tools: z.array(z.string().min(1).max(100)).max(64).optional(),
});

export interface SkillSummary {
  name: string;
  description: string;
}

export interface AgentSkill extends SkillSummary {
  /** Full prompt section injected into the spawned subagent. */
  body: string;
  /** Recommended action tools; advisory only, never a runtime allowlist. */
  tools?: readonly string[];
}

export interface SkillCatalog {
  list(): SkillSummary[];
  get(name: string): AgentSkill | undefined;
  require(name: string): AgentSkill;
}

/** `dist/skills.js` and `src/skills.ts` both resolve to `packages/agent/skills`. */
export function defaultSkillsDir(): string {
  // A CommonJS release bundle has no meaningful import.meta.url; __dirname is
  // the bundle directory, so `../skills` still resolves inside the package.
  const base =
    typeof __dirname === "string" ? __dirname : fileURLToPath(new URL(".", import.meta.url));
  return join(base, "..", "skills");
}

function parseSkillFile(path: string): AgentSkill {
  const text = readFileSync(path, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (match === null) {
    throw new AttackgraphError("VALIDATION_ERROR", "技能文件缺少 YAML frontmatter", { path });
  }
  let frontmatter: unknown;
  try {
    frontmatter = parse(match[1] ?? "");
  } catch (error) {
    throw new AttackgraphError("VALIDATION_ERROR", "技能 frontmatter 不是有效 YAML", {
      path,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  const parsed = SkillFrontmatterSchema.safeParse(frontmatter);
  if (!parsed.success) {
    throw new AttackgraphError("VALIDATION_ERROR", "技能 frontmatter 校验失败", {
      path,
      issues: parsed.error.issues,
    });
  }
  const body = (match[2] ?? "").trim();
  if (body.length === 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "技能正文不能为空", { path });
  }
  return {
    name: parsed.data.name,
    description: parsed.data.description,
    body,
    ...(parsed.data.tools === undefined ? {} : { tools: parsed.data.tools }),
  };
}

/** Load every `<skillsDir>/<name>/SKILL.md`; a missing directory means no skills. */
export function loadSkills(dir = defaultSkillsDir()): AgentSkill[] {
  let entries: string[];
  try {
    entries = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const skills: AgentSkill[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const skill = parseSkillFile(join(dir, entry, SKILL_FILE));
    if (skill.name !== entry) {
      throw new AttackgraphError("VALIDATION_ERROR", "技能目录名必须与 frontmatter name 一致", {
        directory: entry,
        name: skill.name,
      });
    }
    if (seen.has(skill.name)) {
      throw new AttackgraphError("VALIDATION_ERROR", `技能名重复: ${skill.name}`);
    }
    seen.add(skill.name);
    skills.push(skill);
  }
  return skills;
}

/** Immutable catalog shared by the root prompt and the `create_agent` tool. */
export class SkillRegistry implements SkillCatalog {
  private readonly skills: readonly AgentSkill[];
  private readonly byName: ReadonlyMap<string, AgentSkill>;

  constructor(dir = defaultSkillsDir()) {
    this.skills = loadSkills(dir);
    this.byName = new Map(this.skills.map((skill) => [skill.name, skill]));
  }

  list(): SkillSummary[] {
    return this.skills.map(({ name, description }) => ({ name, description }));
  }

  get(name: string): AgentSkill | undefined {
    return this.byName.get(name);
  }

  require(name: string): AgentSkill {
    const skill = this.get(name);
    if (skill === undefined) {
      throw new AttackgraphError("VALIDATION_ERROR", `未知技能: ${name}`, {
        available: this.skills.map((entry) => entry.name),
      });
    }
    return skill;
  }
}
