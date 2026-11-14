import { describe, expect, it } from "vitest";
import {
  buildSystemPrompt,
  GRAPH_DISCIPLINE,
  PROHIBITIONS,
  RECORDING_RULES,
  SUMMARY_RULES,
} from "./prompts.js";

const base = {
  taskName: "example.com 外部评估",
  targets: ["https://example.com", "10.0.0.0/24"],
  mode: "single" as const,
  chain: "example",
};

describe("buildSystemPrompt", () => {
  it("embeds the task identity and chain", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("example.com 外部评估");
    expect(prompt).toContain("https://example.com");
    expect(prompt).toContain("10.0.0.0/24");
    expect(prompt).toContain("`example`");
    expect(prompt).not.toContain("{chain}");
  });

  it("includes recording, discipline, summary, and prohibition rules", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("## 何时记录");
    expect(prompt).toContain("graph_update");
    expect(prompt).toContain("client_event_id");
    expect(prompt).toContain("graph_summary");
    expect(prompt).toContain("REPORT");
    expect(prompt).toContain("## 禁止项");
    expect(prompt).toContain("不虚构");
  });

  it("adds multi-agent handoff guidance only in multi mode", () => {
    expect(buildSystemPrompt(base)).not.toContain("多 Agent 模式");
    const multi = buildSystemPrompt({ ...base, mode: "multi" });
    expect(multi).toContain("多 Agent 模式");
    expect(multi).toContain("communication + refs");
  });

  it("follows the user's language by default and supports an explicit language", () => {
    expect(buildSystemPrompt(base)).toContain("跟随用户当前使用的语言");
    expect(buildSystemPrompt({ ...base, language: "简体中文" })).toContain("使用简体中文");
  });

  it("is deterministic", () => {
    expect(buildSystemPrompt(base)).toBe(buildSystemPrompt(base));
  });

  it("keeps the shared rule sections non-empty", () => {
    for (const section of [GRAPH_DISCIPLINE, RECORDING_RULES, SUMMARY_RULES, PROHIBITIONS]) {
      expect(section.length).toBeGreaterThan(50);
    }
  });
});
