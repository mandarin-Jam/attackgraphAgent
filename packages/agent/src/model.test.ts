import { AttackgraphError } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { createModelProvider, parseModelRef, resolveModel } from "./model.js";

describe("parseModelRef", () => {
  it("splits provider/model at the first slash", () => {
    expect(parseModelRef("openai/gpt-5")).toEqual({ provider: "openai", model: "gpt-5" });
    expect(parseModelRef("openai-compatible/vendor/model")).toEqual({
      provider: "openai-compatible",
      model: "vendor/model",
    });
  });

  it("treats a bare model name as OpenAI", () => {
    expect(parseModelRef("gpt-5")).toEqual({ provider: "openai", model: "gpt-5" });
  });

  it("rejects empty or malformed values", () => {
    expect(() => parseModelRef("  ")).toThrow(AttackgraphError);
    expect(() => parseModelRef("/model")).toThrow(/provider\/model/);
    expect(() => parseModelRef("provider/")).toThrow(/provider\/model/);
  });
});

describe("createModelProvider", () => {
  it("requires an API key for the openai provider", () => {
    expect(() => createModelProvider("openai/gpt-5", {})).toThrow(/OPENAI_API_KEY/);
  });

  it("builds an OpenAI Responses provider", () => {
    const bundle = createModelProvider("openai/gpt-5", { OPENAI_API_KEY: "test-key" });
    expect(bundle.modelName).toBe("gpt-5");
    expect(bundle.useResponses).toBe(true);
    expect(bundle.ref).toEqual({ provider: "openai", model: "gpt-5" });
  });

  it("builds a Chat Completions provider for compatible endpoints", () => {
    const bundle = createModelProvider("openai-compatible/local-model", {
      ATTACKGRAPH_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
    });
    expect(bundle.modelName).toBe("local-model");
    expect(bundle.useResponses).toBe(false);
  });

  it("builds an OpenAI-compatible provider for DeepSeek", () => {
    const bundle = createModelProvider("deepseek/deepseek-flash", {
      DEEPSEEK_API_KEY: "test-key",
    });
    expect(bundle.modelName).toBe("deepseek-flash");
    expect(bundle.useResponses).toBe(false);
    expect(bundle.ref).toEqual({ provider: "deepseek", model: "deepseek-flash" });
  });

  it("requires a DeepSeek or shared OpenAI key", () => {
    expect(() => createModelProvider("deepseek/deepseek-flash", {})).toThrow(/DEEPSEEK_API_KEY/);
    expect(() =>
      createModelProvider("deepseek/deepseek-flash", { OPENAI_API_KEY: "shared" }),
    ).not.toThrow();
  });

  it("rejects unsupported providers with the supported list", () => {
    const error = (() => {
      try {
        createModelProvider("anthropic/claude", { OPENAI_API_KEY: "test" });
      } catch (caught) {
        return caught as AttackgraphError;
      }
      return undefined;
    })();
    expect(error?.code).toBe("AGENT_ERROR");
    expect(error?.details?.supported).toEqual(["openai", "openai-compatible", "deepseek"]);
  });

  it("resolves a concrete model object without network access", async () => {
    const { model, bundle } = await resolveModel("openai/gpt-5", {
      OPENAI_API_KEY: "test-key",
    });
    expect(model).toBeDefined();
    expect(bundle.modelName).toBe("gpt-5");
    expect(bundle.provider).toBeDefined();
  });
});
