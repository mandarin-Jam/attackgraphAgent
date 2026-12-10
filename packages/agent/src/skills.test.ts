import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_SKILL_CATALOG, loadSkills, SkillRegistry } from "./skills.js";

let root: string | undefined;

afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function skillDir(files: Record<string, string>): Promise<string> {
  root = await mkdtemp(join(tmpdir(), "attackgraph-skills-"));
  for (const [name, body] of Object.entries(files)) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, "SKILL.md"), body, "utf8");
  }
  return root;
}

const valid = `---
name: web-recon
description: 侦察技能
tools:
  - exec_command
---
# 侦察
先看首页。`;

describe("skills", () => {
  it("parses frontmatter, body, and optional tools", async () => {
    const dir = await skillDir({
      "web-recon": valid,
      "no-tools": `---
name: no-tools
description: 无工具白名单
---
正文`,
    });
    const skills = loadSkills(dir);
    expect(skills).toHaveLength(2);
    expect(skills.find((skill) => skill.name === "web-recon")).toMatchObject({
      tools: ["exec_command"],
    });
    expect(skills.find((skill) => skill.name === "no-tools")?.tools).toBeUndefined();

    const registry = new SkillRegistry(dir);
    expect(registry.list().map((skill) => skill.name)).toEqual(["no-tools", "web-recon"]);
    expect(registry.require("web-recon").body).toContain("首页");
  });

  it("skips plain Markdown files and accepts imported metadata", async () => {
    root = await mkdtemp(join(tmpdir(), "attackgraph-skills-"));
    await mkdir(join(root, "reference-notes"), { recursive: true });
    await writeFile(
      join(root, "reference-notes", "SKILL.md"),
      "# 纯说明\n没有 frontmatter",
      "utf8",
    );
    await mkdir(join(root, "imported"), { recursive: true });
    await writeFile(
      join(root, "imported", "SKILL.md"),
      `---\nname: imported\ndescription: 导入技能\nmetadata:\n  tags: a,b\n---\n正文`,
      "utf8",
    );

    expect(loadSkills(root).map((skill) => skill.name)).toEqual(["imported"]);
  });

  it("rejects missing frontmatter, invalid fields, empty bodies, and name mismatches", async () => {
    const noFrontmatter = await skillDir({ broken: "# 标题\n正文" });
    expect(loadSkills(noFrontmatter)).toEqual([]);

    const emptyBody = await skillDir({ empty: `---\nname: empty\ndescription: x\n---\n` });
    expect(() => loadSkills(emptyBody)).toThrow(/正文不能为空/);

    const mismatch = await skillDir({ dirname: valid });
    expect(() => loadSkills(mismatch)).toThrow(/目录名/);

    const badName = await skillDir({
      bad: `---\nname: Bad Name\ndescription: x\n---\nbody`,
    });
    expect(() => loadSkills(badName)).toThrow(/frontmatter 校验失败/);
  });

  it("accepts a complete long description within the relaxed limit", async () => {
    const description = "触发条件：".concat("A".repeat(1500));
    const dir = await skillDir({
      "long-description": `---\nname: long-description\ndescription: ${description}\n---\n正文`,
    });
    const skill = loadSkills(dir)[0];
    expect(skill?.description).toBe(description);
  });

  it("loads skills organized in category subdirectories", async () => {
    root = await mkdtemp(join(tmpdir(), "attackgraph-skills-"));
    await mkdir(join(root, "auth", "web-recon"), { recursive: true });
    await writeFile(join(root, "auth", "web-recon", "SKILL.md"), valid, "utf8");
    await mkdir(join(root, "flat-skill"), { recursive: true });
    await writeFile(
      join(root, "flat-skill", "SKILL.md"),
      `---\nname: flat-skill\ndescription: 扁平技能\n---\n正文`,
      "utf8",
    );

    const skills = loadSkills(root);
    expect(skills.map((skill) => skill.name).sort()).toEqual(["flat-skill", "web-recon"]);
    expect(new SkillRegistry(root).require("web-recon").body).toContain("首页");
  });

  it("reports unknown skills with the available catalog", async () => {
    const dir = await skillDir({ "web-recon": valid });
    const registry = new SkillRegistry(dir);
    expect(() => registry.require("nope")).toThrow(/未知技能: nope/);
    expect(registry.get("web-recon")?.name).toBe("web-recon");
  });

  it("treats a missing directory as an empty catalog", () => {
    expect(loadSkills("/definitely/not/a/skill/dir")).toEqual([]);
    expect(EMPTY_SKILL_CATALOG.list()).toEqual([]);
    expect(EMPTY_SKILL_CATALOG.get("web-recon")).toBeUndefined();
    expect(() => EMPTY_SKILL_CATALOG.require("web-recon")).toThrow(/未知技能/);
  });
});
