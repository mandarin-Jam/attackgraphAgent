import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AttackgraphError } from "@attackgraph/shared";
import { parse } from "yaml";
import { z } from "zod";

/**
 * User-managed skill packs, read from `~/.config/attackgraph/skills`. A skill
 * is a `SKILL.md` file with YAML frontmatter: the catalog (name/description) is
 * visible to the composer agent, while the body is injected only into the spawned
 * task agent's system prompt.
 */

export const SKILL_FILE = "SKILL.md";
/** Keep the catalog compact while allowing complete trigger descriptions. */
export const SKILL_DESCRIPTION_MAX = 2000;
const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const SkillFrontmatterSchema = z.strictObject({
  name: z.string().regex(SKILL_NAME_PATTERN, "技能名必须为小写字母、数字或连字符"),
  /** Composer catalog selection summary; full trigger details belong in the body. */
  description: z.string().trim().min(1).max(SKILL_DESCRIPTION_MAX),
  tools: z.array(z.string().min(1).max(100)).max(64).optional(),
  /** Imported packs (e.g. Claude skills) carry tags/category here; keep it without parsing. */
  metadata: z.unknown().optional(),
});

export interface SkillSummary {
  name: string;
  description: string;
}

export interface AgentSkill extends SkillSummary {
  /** Full prompt section injected into the spawned task agent. */
  body: string;
  /** Recommended action tools; advisory only, never a runtime allowlist. */
  tools?: readonly string[];
}

export interface SkillCatalog {
  list(): SkillSummary[];
  get(name: string): AgentSkill | undefined;
  require(name: string): AgentSkill;
}

/** Catalog used when no skills directory is configured. */
export const EMPTY_SKILL_CATALOG: SkillCatalog = {
  list: () => [],
  get: () => undefined,
  require(name: string): AgentSkill {
    throw new AttackgraphError("VALIDATION_ERROR", `未知技能: ${name}`, { available: [] });
  },
};

function parseSkillFile(path: string): AgentSkill | undefined {
  const text = readFileSync(path, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  // 导入的裸 Markdown 说明文件没有 frontmatter；跳过而不是让整个目录加载失败。
  if (match === null) return undefined;
  let frontmatter: unknown;
  try {
    frontmatter = parse(match[1] ?? "");
  } catch (error) {
    throw new AttackgraphError("VALIDATION_ERROR", "技能 frontmatter 不是有效 YAML", {
      path,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  // 没有 name/description 的同名说明文件也不算技能。
  if (!isSkillFrontmatter(frontmatter)) return undefined;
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

/** frontmatter 同时声明了 `name` 与 `description` 才当作技能；其余视为普通文档。 */
function isSkillFrontmatter(value: unknown): boolean {
  return typeof value === "object" && value !== null && "name" in value && "description" in value;
}

/**
 * 技能目录可扁平放置（`<skillsDir>/<name>/SKILL.md`），也可按分类多一层
 * （`<skillsDir>/<category>/<name>/SKILL.md`）。分类目录本身没有 SKILL.md，
 * 不能当作技能去解析——否则用户自行归类技能就会让整个目录加载失败。
 */
function skillDirs(dir: string): { directory: string; path: string }[] {
  if (!existsSync(dir)) return [];
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  const dirs: { directory: string; path: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort(byName)) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    if (existsSync(join(path, SKILL_FILE))) {
      dirs.push({ directory: entry.name, path });
      continue;
    }
    // 没有 SKILL.md 的同层目录视为分类，展开其子目录。
    for (const child of readdirSync(path, { withFileTypes: true }).sort(byName)) {
      if (!child.isDirectory()) continue;
      const childPath = join(path, child.name);
      if (existsSync(join(childPath, SKILL_FILE))) {
        dirs.push({ directory: child.name, path: childPath });
      }
    }
  }
  return dirs;
}

/** Load every `<skillsDir>/(<category>/)<name>/SKILL.md`; a missing directory means no skills. */
export function loadSkills(dir: string): AgentSkill[] {
  const skills: AgentSkill[] = [];
  const seen = new Set<string>();
  for (const { directory, path } of skillDirs(dir)) {
    const skill = parseSkillFile(join(path, SKILL_FILE));
    if (skill === undefined) continue;
    if (skill.name !== directory) {
      throw new AttackgraphError("VALIDATION_ERROR", "技能目录名必须与 frontmatter name 一致", {
        directory,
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

/** Immutable catalog shared by the composer prompt and the `create_agent` tool. */
export class SkillRegistry implements SkillCatalog {
  private readonly skills: readonly AgentSkill[];
  private readonly byName: ReadonlyMap<string, AgentSkill>;

  constructor(dir: string) {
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
