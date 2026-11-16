import { AttackgraphError, type ModelProviderSettings } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  createModelProvider,
  DEEPSEEK_BASE_URL,
  discoverModels,
  modelProviderTargets,
  OPENAI_BASE_URL,
  parseModelRef,
  resolveModel,
} from "./model.js";

const deepseek: ModelProviderSettings = { provider: "deepseek", apiKey: "test-key" };
const openai: ModelProviderSettings = { provider: "openai", apiKey: "test-key" };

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
  it("requires model.api_key", () => {
    expect(() => createModelProvider("openai/gpt-5", undefined)).toThrow(/model\.api_key/);
    expect(() => createModelProvider("openai/gpt-5", { provider: "openai", apiKey: " " })).toThrow(
      /model\.api_key/,
    );
  });

  it("builds an OpenAI Responses provider", () => {
    const bundle = createModelProvider("openai/gpt-5", openai);
    expect(bundle.modelName).toBe("gpt-5");
    expect(bundle.useResponses).toBe(true);
    expect(bundle.ref).toEqual({ provider: "openai", model: "gpt-5" });
  });

  it("builds a Chat Completions provider for compatible endpoints", () => {
    const bundle = createModelProvider("openai-compatible/local-model", {
      provider: "openai-compatible",
      apiKey: "test-key",
      baseUrl: "http://127.0.0.1:11434/v1",
    });
    expect(bundle.modelName).toBe("local-model");
    expect(bundle.useResponses).toBe(false);
  });

  it("builds an OpenAI-compatible provider for DeepSeek", () => {
    const bundle = createModelProvider("deepseek/deepseek-flash", deepseek);
    expect(bundle.modelName).toBe("deepseek-flash");
    expect(bundle.useResponses).toBe(false);
    expect(bundle.ref).toEqual({ provider: "deepseek", model: "deepseek-flash" });
  });

  it("rejects a task model whose provider differs from config.yaml", () => {
    expect(() => createModelProvider("openai/gpt-5", deepseek)).toThrow(/不一致/);
  });

  it("rejects unsupported providers with the supported list", () => {
    const error = (() => {
      try {
        createModelProvider("anthropic/claude", { provider: "anthropic", apiKey: "test" });
      } catch (caught) {
        return caught as AttackgraphError;
      }
      return undefined;
    })();
    expect(error?.code).toBe("AGENT_ERROR");
    expect(error?.details?.supported).toEqual(["openai", "openai-compatible", "deepseek"]);
  });

  it("resolves a concrete model object without network access", async () => {
    const { model, bundle } = await resolveModel("openai/gpt-5", openai);
    expect(model).toBeDefined();
    expect(bundle.modelName).toBe("gpt-5");
    expect(bundle.provider).toBeDefined();
  });
});

describe("modelProviderTargets", () => {
  it("uses the provider default address", () => {
    expect(modelProviderTargets(deepseek)).toEqual([
      { provider: "deepseek", baseUrl: DEEPSEEK_BASE_URL, apiKey: "test-key" },
    ]);
    expect(modelProviderTargets(openai)).toEqual([
      { provider: "openai", baseUrl: OPENAI_BASE_URL, apiKey: "test-key" },
    ]);
  });

  it("honors a configured gateway address", () => {
    expect(
      modelProviderTargets({
        provider: "openai-compatible",
        apiKey: "gateway-key",
        baseUrl: "https://gateway.example.com/v1",
      }),
    ).toEqual([
      {
        provider: "openai-compatible",
        baseUrl: "https://gateway.example.com/v1",
        apiKey: "gateway-key",
      },
    ]);
  });

  it("returns no target without model config", () => {
    expect(modelProviderTargets(undefined)).toEqual([]);
  });
});

describe("discoverModels", () => {
  it("reads model ids from the configured provider address", async () => {
    const requested: string[] = [];
    const catalog = await discoverModels({
      config: {
        provider: "deepseek",
        apiKey: "key",
        baseUrl: "https://api.deepseek.com/v1",
      },
      fetch: (async (input: string | URL | Request) => {
        requested.push(String(input));
        return new Response(
          JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    expect(requested).toEqual(["https://api.deepseek.com/v1/models"]);
    expect(catalog.errors).toEqual([]);
    expect(catalog.models).toEqual([
      { value: "deepseek/deepseek-chat", provider: "deepseek", model: "deepseek-chat" },
      { value: "deepseek/deepseek-reasoner", provider: "deepseek", model: "deepseek-reasoner" },
    ]);
  });

  it("sends the configured API key", async () => {
    let authorization: string | undefined;
    const catalog = await discoverModels({
      config: { provider: "openai", apiKey: "sk-test" },
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        authorization = new Headers(init?.headers).get("authorization") ?? undefined;
        return new Response(JSON.stringify({ data: [{ id: "gpt-5" }] }), { status: 200 });
      }) as typeof fetch,
    });

    expect(authorization).toBe("Bearer sk-test");
    expect(catalog.models).toEqual([{ value: "openai/gpt-5", provider: "openai", model: "gpt-5" }]);
  });

  it("reports missing config and unreachable addresses without throwing", async () => {
    const missing = await discoverModels({});
    expect(missing.models).toEqual([]);
    expect(missing.errors[0]?.message).toMatch(/未配置/);

    const failed = await discoverModels({
      config: { provider: "openai", apiKey: "key" },
      fetch: (async () => new Response("nope", { status: 500 })) as typeof fetch,
    });
    expect(failed.models).toEqual([]);
    expect(failed.errors[0]).toMatchObject({ provider: "openai", message: "HTTP 500" });
  });
});
