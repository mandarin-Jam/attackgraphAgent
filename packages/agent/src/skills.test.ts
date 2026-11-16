import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadSkills, SkillRegistry } from "./skills.js";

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
  - run_command
---
# 侦察
先看首页。`;

describe("skills", () => {
  it("loads the repo skill catalog", () => {
    const registry = new SkillRegistry();
    expect(registry.list().map((skill) => skill.name)).toEqual([
      "toolset",
      "web-authz",
      "web-injection",
      "web-recon",
    ]);
    const recon = registry.require("web-recon");
    expect(recon.description).toContain("侦察");
    expect(recon.body).toContain("首页");
    expect(recon.tools).toContain("run_command");
  });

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
      tools: ["run_command"],
    });
    expect(skills.find((skill) => skill.name === "no-tools")?.tools).toBeUndefined();
  });

  it("rejects missing frontmatter, invalid fields, empty bodies, and name mismatches", async () => {
    const noFrontmatter = await skillDir({ broken: "# 标题\n正文" });
    expect(() => loadSkills(noFrontmatter)).toThrow(/frontmatter/);

    const emptyBody = await skillDir({ empty: `---\nname: empty\ndescription: x\n---\n` });
    expect(() => loadSkills(emptyBody)).toThrow(/正文不能为空/);

    const mismatch = await skillDir({ dirname: valid });
    expect(() => loadSkills(mismatch)).toThrow(/目录名/);

    const badName = await skillDir({
      bad: `---\nname: Bad Name\ndescription: x\n---\nbody`,
    });
    expect(() => loadSkills(badName)).toThrow(/frontmatter 校验失败/);
  });

  it("reports unknown skills with the available catalog", () => {
    const registry = new SkillRegistry();
    expect(() => registry.require("nope")).toThrow(/未知技能: nope/);
    expect(registry.get("web-authz")?.name).toBe("web-authz");
  });

  it("treats a missing directory as an empty catalog", () => {
    expect(loadSkills("/definitely/not/a/skill/dir")).toEqual([]);
  });
});
